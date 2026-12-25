/**
 * Same-context WebGL2 RGBA → BT.709 limited-range YUV420 converter.
 *
 * - Branchless packed shaders for both planar **I420** and semi-planar
 *   **NV12**: four output bytes per RGBA8 texel are packed into an FBO of
 *   `(W / 4) × (H * 3 / 2)` so `readPixels` produces the exact FFmpeg rawvideo
 *   byte layout with a single readback.
 * - BT.709 limited range (Y: 16..235, U/V: 16..240) with the exact coefficients
 *   from the research notes.
 * - Async 4-slot PBO ring (`clampPboRingSize`, 2..4). `fenceSync` + a single
 *   `gl.flush()` happen on enqueue; the fence wait NEVER calls `gl.flush()`
 *   (ANGLE-Vulkan would re-submit the queue and starve the fence).
 * - Synchronous `readPixels` fallback when PBOs are unavailable.
 *
 * The module is DOM-free at import time so it can be loaded by headless tests.
 */
import { clampPboRingSize } from '../../common/configSchema.js';
import { createMessageChannelYield, type YieldFn } from './virtualClock.js';

export type GpuYuvFormat = 'i420' | 'nv12';

export const GPU_PBO_RING_DEFAULT = 4;
export const GPU_PBO_RING_MAX = 4;
export const GPU_PBO_RING_MIN = 2;

/** BT.709 limited-range coefficients shared by the GLSL shaders and JS mirrors. */
export const YUV_BT709 = {
  kr: 0.2126,
  kg: 0.7152,
  kb: 0.0722,
  luma: [0.2126, 0.7152, 0.0722] as const,
  cb: [-0.1145721, -0.3854278, 0.5] as const,
  cr: [0.5, -0.4541529, -0.045847] as const,
  yMin: 16,
  yMax: 235,
  cMin: 16,
  cMax: 240,
  yScale: 219 / 255,
  yBias: 16 / 255,
  cScale: 224 / 255,
  cBias: 128 / 255,
} as const;

export interface PackedOutputSize {
  readonly outWidth: number;
  readonly outHeight: number;
  readonly frameBytes: number;
  readonly format: GpuYuvFormat;
}

/** Output RGBA8 FBO size + raw byte length for a `width × height` source. */
export function packedOutputSize(
  width: number,
  height: number,
  format: GpuYuvFormat = 'i420',
): PackedOutputSize {
  return {
    outWidth: Math.max(1, Math.floor(width / 4)),
    outHeight: Math.max(1, Math.floor((height * 3) / 2)),
    frameBytes: Math.floor((width * height * 3) / 2),
    format,
  };
}

/** `width % 8 === 0 && height % 4 === 0` → aligned packed I420 shader is valid. */
export function isSupportedYuvDimensions(
  width: number,
  height: number,
  format: GpuYuvFormat = 'i420',
): boolean {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return false;
  }
  if (width % 4 !== 0 || height % 2 !== 0) return false;
  return format === 'nv12' ? true : width % 8 === 0 && height % 4 === 0;
}

export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  // Fullscreen triangle from gl_VertexID (no vertex buffer needed).
  vec2 pos = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const COMMON_FRAGMENT_HELPERS = `
const vec3 BT709_LUMA = vec3(0.2126, 0.7152, 0.0722);
const float BT709_KR = 0.2126;
const float BT709_KB = 0.0722;
const float Y_SCALE = 219.0 / 255.0;
const float Y_BIAS = 16.0 / 255.0;
const float C_SCALE = 224.0 / 255.0;
const float C_BIAS = 128.0 / 255.0;

vec3 rgbAt(vec2 pixel) {
  vec2 uv = (pixel + 0.5) / uSrcSize;
  uv.y = mix(uv.y, 1.0 - uv.y, uFlipY);
  return texture(uSource, uv).rgb;
}

float yByteFromRgb(vec3 rgb) {
  return Y_BIAS + Y_SCALE * clamp(dot(rgb, BT709_LUMA), 0.0, 1.0);
}

float uByteFromRgb(vec3 rgb) {
  float y = dot(rgb, BT709_LUMA);
  float u = (rgb.b - y) / (2.0 * (1.0 - BT709_KB));
  return C_BIAS + C_SCALE * clamp(u, -0.5, 0.5);
}

float vByteFromRgb(vec3 rgb) {
  float y = dot(rgb, BT709_LUMA);
  float v = (rgb.r - y) / (2.0 * (1.0 - BT709_KR));
  return C_BIAS + C_SCALE * clamp(v, -0.5, 0.5);
}

vec3 chromaAverage2x2(float cx, float cy) {
  vec2 base = vec2(cx * 2.0, cy * 2.0);
  vec3 a = rgbAt(base);
  vec3 b = rgbAt(base + vec2(1.0, 0.0));
  vec3 c = rgbAt(base + vec2(0.0, 1.0));
  vec3 d = rgbAt(base + vec2(1.0, 1.0));
  return (a + b + c + d) * 0.25;
}
`;

/**
 * Branchless packed planar I420: bytes `[Y plane | U plane | V plane]`.
 * Requires `width % 8 === 0 && height % 4 === 0`.
 */
export const I420_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform vec2 uOutSize;
uniform float uFlipY;
out vec4 outColor;
${COMMON_FRAGMENT_HELPERS}
void main() {
  vec2 texel = floor(gl_FragCoord.xy);
  float w = uSrcSize.x;
  float h = uSrcSize.y;
  float outW = uOutSize.x;
  float byteIndex = (texel.y * outW + texel.x) * 4.0;

  float yPlaneBytes = w * h;
  float chromaPlaneBytes = yPlaneBytes * 0.25;
  float cw = w * 0.5;

  // Plane selection via step() (no dynamic branches).
  float isY = 1.0 - step(yPlaneBytes, byteIndex);
  float isU = step(yPlaneBytes, byteIndex) * (1.0 - step(yPlaneBytes + chromaPlaneBytes, byteIndex));
  float isV = step(yPlaneBytes + chromaPlaneBytes, byteIndex);

  // --- Y plane: 4 consecutive luma bytes per texel ---
  float yRow = clamp(floor(byteIndex / w), 0.0, h - 1.0);
  float yCol = clamp(byteIndex - yRow * w, 0.0, w - 4.0);
  vec4 yPack = vec4(
    yByteFromRgb(rgbAt(vec2(yCol + 0.0, yRow))),
    yByteFromRgb(rgbAt(vec2(yCol + 1.0, yRow))),
    yByteFromRgb(rgbAt(vec2(yCol + 2.0, yRow))),
    yByteFromRgb(rgbAt(vec2(yCol + 3.0, yRow)))
  );

  // --- U plane ---
  float uIndex = max(byteIndex - yPlaneBytes, 0.0);
  float uRow = clamp(floor(uIndex / cw), 0.0, h * 0.5 - 1.0);
  float uCol = clamp(uIndex - uRow * cw, 0.0, cw - 4.0);
  vec4 uPack = vec4(
    uByteFromRgb(chromaAverage2x2(uCol + 0.0, uRow)),
    uByteFromRgb(chromaAverage2x2(uCol + 1.0, uRow)),
    uByteFromRgb(chromaAverage2x2(uCol + 2.0, uRow)),
    uByteFromRgb(chromaAverage2x2(uCol + 3.0, uRow))
  );

  // --- V plane ---
  float vIndex = max(byteIndex - yPlaneBytes - chromaPlaneBytes, 0.0);
  float vRow = clamp(floor(vIndex / cw), 0.0, h * 0.5 - 1.0);
  float vCol = clamp(vIndex - vRow * cw, 0.0, cw - 4.0);
  vec4 vPack = vec4(
    vByteFromRgb(chromaAverage2x2(vCol + 0.0, vRow)),
    vByteFromRgb(chromaAverage2x2(vCol + 1.0, vRow)),
    vByteFromRgb(chromaAverage2x2(vCol + 2.0, vRow)),
    vByteFromRgb(chromaAverage2x2(vCol + 3.0, vRow))
  );

  outColor = yPack * isY + uPack * isU + vPack * isV;
}
`;

/**
 * Branchless packed semi-planar NV12: `[Y plane | interleaved UV plane]`.
 * Requires `width % 4 === 0 && height % 2 === 0`.
 */
export const NV12_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uSrcSize;
uniform vec2 uOutSize;
uniform float uFlipY;
out vec4 outColor;
${COMMON_FRAGMENT_HELPERS}
void main() {
  vec2 texel = floor(gl_FragCoord.xy);
  float w = uSrcSize.x;
  float h = uSrcSize.y;
  float outW = uOutSize.x;
  float byteIndex = (texel.y * outW + texel.x) * 4.0;
  float yPlaneBytes = w * h;

  float isY = 1.0 - step(yPlaneBytes, byteIndex);
  float isUV = step(yPlaneBytes, byteIndex);

  // --- Y plane ---
  float yRow = clamp(floor(byteIndex / w), 0.0, h - 1.0);
  float yCol = clamp(byteIndex - yRow * w, 0.0, w - 4.0);
  vec4 yPack = vec4(
    yByteFromRgb(rgbAt(vec2(yCol + 0.0, yRow))),
    yByteFromRgb(rgbAt(vec2(yCol + 1.0, yRow))),
    yByteFromRgb(rgbAt(vec2(yCol + 2.0, yRow))),
    yByteFromRgb(rgbAt(vec2(yCol + 3.0, yRow)))
  );

  // --- Interleaved UV plane: [U0, V0, U1, V1] per RGBA texel ---
  float uvRow = clamp(texel.y - h, 0.0, h * 0.5 - 1.0);
  float cx0 = texel.x * 2.0;
  float cx1 = cx0 + 1.0;
  vec3 avg0 = chromaAverage2x2(cx0, uvRow);
  vec3 avg1 = chromaAverage2x2(cx1, uvRow);
  vec4 uvPack = vec4(
    uByteFromRgb(avg0),
    vByteFromRgb(avg0),
    uByteFromRgb(avg1),
    vByteFromRgb(avg1)
  );

  outColor = yPack * isY + uvPack * isUV;
}
`;

export interface GpuYuv420Options {
  gl: WebGL2RenderingContext;
  width: number;
  height: number;
  format?: GpuYuvFormat;
  /** Clamped to [2, 4]; default 4. */
  pboRingSize?: number;
  /** Flip source V when the source render texture is Y-inverted (Pixi default: true). */
  flipY?: boolean;
  /** Inject a custom yield for fence polling (tests). */
  yieldFn?: YieldFn;
}

export interface GpuYuv420Frame {
  readonly bytes: Uint8Array;
  readonly format: GpuYuvFormat;
  readonly width: number;
  readonly height: number;
  readonly slot: number;
  readonly usedPbo: boolean;
}

export interface PendingYuvFrame {
  readonly slot: number;
  read(): Promise<GpuYuv420Frame>;
}

export interface GpuYuv420Diagnostics {
  readonly format: GpuYuvFormat;
  readonly width: number;
  readonly height: number;
  readonly outWidth: number;
  readonly outHeight: number;
  readonly frameBytes: number;
  readonly pboRingSize: number;
  readonly framesConverted: number;
  readonly fallbackReads: number;
  readonly fenceTimeouts: number;
}

interface CapturedGlState {
  framebuffer: WebGLFramebuffer | null;
  viewport: Int32Array;
  program: WebGLProgram | null;
  vao: WebGLVertexArrayObject | null;
  activeTexture: number;
  texture2d: WebGLTexture | null;
  pbo: WebGLBuffer | null;
  scissorTest: boolean;
  blend: boolean;
  depthTest: boolean;
  cullFace: boolean;
  stencilTest: boolean;
  colorMask: boolean[];
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) throw new Error('gpuYuv420: gl.createShader failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(`gpuYuv420: shader compile failed: ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertex);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragment);
  const program = gl.createProgram();
  if (program === null) throw new Error('gpuYuv420: gl.createProgram failed');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'unknown program link error';
    gl.deleteProgram(program);
    throw new Error(`gpuYuv420: program link failed: ${log}`);
  }
  return program;
}

function captureGlState(gl: WebGL2RenderingContext): CapturedGlState {
  const colorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];
  return {
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
    viewport: new Int32Array(gl.getParameter(gl.VIEWPORT) as Int32Array),
    program: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
    activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE) as number,
    texture2d: gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null,
    pbo: gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null,
    scissorTest: gl.isEnabled(gl.SCISSOR_TEST),
    blend: gl.isEnabled(gl.BLEND),
    depthTest: gl.isEnabled(gl.DEPTH_TEST),
    cullFace: gl.isEnabled(gl.CULL_FACE),
    stencilTest: gl.isEnabled(gl.STENCIL_TEST),
    colorMask: [
      colorMask[0] !== false,
      colorMask[1] !== false,
      colorMask[2] !== false,
      colorMask[3] !== false,
    ],
  };
}

function restoreGlState(gl: WebGL2RenderingContext, state: CapturedGlState): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, state.framebuffer);
  gl.viewport(
    state.viewport[0] ?? 0,
    state.viewport[1] ?? 0,
    state.viewport[2] ?? 0,
    state.viewport[3] ?? 0,
  );
  gl.useProgram(state.program);
  gl.bindVertexArray(state.vao);
  gl.activeTexture(state.activeTexture);
  gl.bindTexture(gl.TEXTURE_2D, state.texture2d);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, state.pbo);
  const toggle = (cap: number, enabled: boolean) => {
    if (enabled) gl.enable(cap);
    else gl.disable(cap);
  };
  toggle(gl.SCISSOR_TEST, state.scissorTest);
  toggle(gl.BLEND, state.blend);
  toggle(gl.DEPTH_TEST, state.depthTest);
  toggle(gl.CULL_FACE, state.cullFace);
  toggle(gl.STENCIL_TEST, state.stencilTest);
  gl.colorMask(
    state.colorMask[0] ?? true,
    state.colorMask[1] ?? true,
    state.colorMask[2] ?? true,
    state.colorMask[3] ?? true,
  );
}

interface PboSlot {
  readonly buffer: WebGLBuffer;
}

/** Same-context WebGL2 BT.709 YUV420 converter with an async PBO ring. */
export class GpuYuv420Converter {
  readonly width: number;
  readonly height: number;
  readonly format: GpuYuvFormat;
  readonly pboRingSize: number;
  readonly outWidth: number;
  readonly outHeight: number;
  readonly frameBytes: number;

  private readonly gl: WebGL2RenderingContext;
  private readonly flipY: number;
  private readonly yieldFn: YieldFn;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject | null;
  private readonly fbo: WebGLFramebuffer;
  private readonly outTexture: WebGLTexture;
  private readonly pboSlots: PboSlot[] = [];
  private readonly uniformSource: WebGLUniformLocation | null;
  private readonly uniformSrcSize: WebGLUniformLocation | null;
  private readonly uniformOutSize: WebGLUniformLocation | null;
  private readonly uniformFlipY: WebGLUniformLocation | null;
  private nextSlot = 0;
  private pendingCount = 0;
  private disposed = false;
  private framesConverted = 0;
  private fallbackReads = 0;
  private fenceTimeouts = 0;

  constructor(options: GpuYuv420Options) {
    const { gl, width, height } = options;
    const format = options.format ?? 'i420';
    if (!isSupportedYuvDimensions(width, height, format)) {
      throw new RangeError(
        `gpuYuv420: unsupported dimensions ${width}x${height} for ${format} (need width%4==0, height%2==0; I420 also width%8==0, height%4==0)`,
      );
    }
    this.gl = gl;
    this.width = width;
    this.height = height;
    this.format = format;
    this.flipY = options.flipY === false ? 0 : 1;
    this.yieldFn = options.yieldFn ?? createMessageChannelYield();
    this.pboRingSize = clampPboRingSize(options.pboRingSize ?? GPU_PBO_RING_DEFAULT);
    const packed = packedOutputSize(width, height, format);
    this.outWidth = packed.outWidth;
    this.outHeight = packed.outHeight;
    this.frameBytes = packed.frameBytes;

    this.program = linkProgram(
      gl,
      FULLSCREEN_VERTEX_SHADER,
      format === 'nv12' ? NV12_FRAGMENT_SHADER : I420_FRAGMENT_SHADER,
    );
    this.uniformSource = gl.getUniformLocation(this.program, 'uSource');
    this.uniformSrcSize = gl.getUniformLocation(this.program, 'uSrcSize');
    this.uniformOutSize = gl.getUniformLocation(this.program, 'uOutSize');
    this.uniformFlipY = gl.getUniformLocation(this.program, 'uFlipY');

    const state = captureGlState(gl);
    try {
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);

      this.outTexture = this.createOutputTexture();
      this.fbo = this.createFramebuffer(this.outTexture);
      for (let i = 0; i < this.pboRingSize; i += 1) {
        const buffer = gl.createBuffer();
        if (buffer === null) throw new Error('gpuYuv420: gl.createBuffer failed for PBO');
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, this.frameBytes, gl.STREAM_READ);
        this.pboSlots.push({ buffer });
      }
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, state.pbo);
      gl.bindVertexArray(state.vao);
      gl.bindTexture(gl.TEXTURE_2D, state.texture2d);
      gl.bindFramebuffer(gl.FRAMEBUFFER, state.framebuffer);
      gl.viewport(
        state.viewport[0] ?? 0,
        state.viewport[1] ?? 0,
        state.viewport[2] ?? 0,
        state.viewport[3] ?? 0,
      );
    }
  }

  private createOutputTexture(): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (texture === null) throw new Error('gpuYuv420: gl.createTexture failed');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, this.outWidth, this.outHeight);
    return texture;
  }

  private createFramebuffer(texture: WebGLTexture): WebGLFramebuffer {
    const gl = this.gl;
    const fbo = gl.createFramebuffer();
    if (fbo === null) throw new Error('gpuYuv420: gl.createFramebuffer failed');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`gpuYuv420: incomplete framebuffer (0x${status.toString(16)})`);
    }
    return fbo;
  }

  /** Diagnostics snapshot (also used by `getDiagnostics()` on the bridge). */
  get diagnostics(): GpuYuv420Diagnostics {
    return {
      format: this.format,
      width: this.width,
      height: this.height,
      outWidth: this.outWidth,
      outHeight: this.outHeight,
      frameBytes: this.frameBytes,
      pboRingSize: this.pboRingSize,
      framesConverted: this.framesConverted,
      fallbackReads: this.fallbackReads,
      fenceTimeouts: this.fenceTimeouts,
    };
  }

  /** True when the async PBO ring can accept another frame without waiting. */
  get hasFreeSlot(): boolean {
    return this.pendingCount < this.pboRingSize;
  }

  /** Draw the source texture into the packed output FBO (shared by both paths). */
  private drawPack(sourceTexture: WebGLTexture): CapturedGlState {
    const gl = this.gl;
    const state = captureGlState(gl);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.uniform1i(this.uniformSource, 0);
    gl.uniform2f(this.uniformSrcSize, this.width, this.height);
    gl.uniform2f(this.uniformOutSize, this.outWidth, this.outHeight);
    gl.uniform1f(this.uniformFlipY, this.flipY);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return state;
  }

  /**
   * Enqueue one async conversion into the next PBO ring slot.
   * Call `read()` on the returned handle (in FIFO order) to harvest the bytes.
   */
  enqueue(sourceTexture: WebGLTexture): PendingYuvFrame {
    if (this.disposed) throw new Error('gpuYuv420: converter disposed');
    const gl = this.gl;
    const slot = this.nextSlot;
    this.nextSlot = (this.nextSlot + 1) % this.pboRingSize;
    const pbo = this.pboSlots[slot]?.buffer;
    if (pbo === undefined) throw new Error(`gpuYuv420: PBO slot ${slot} missing`);

    const state = this.drawPack(sourceTexture);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.readPixels(0, 0, this.outWidth, this.outHeight, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (fence === null) throw new Error('gpuYuv420: gl.fenceSync failed');
    // Single flush per enqueue; NEVER inside the fence wait loop.
    gl.flush();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, state.pbo);
    restoreGlState(gl, state);

    this.pendingCount += 1;
    let consumed = false;
    return {
      slot,
      read: async (): Promise<GpuYuv420Frame> => {
        if (consumed) throw new Error('gpuYuv420: pending frame already read');
        consumed = true;
        const bytes = await this.readSlot(slot, fence);
        this.pendingCount = Math.max(0, this.pendingCount - 1);
        this.framesConverted += 1;
        return {
          bytes,
          format: this.format,
          width: this.width,
          height: this.height,
          slot,
          usedPbo: true,
        };
      },
    };
  }

  /** Convenience: enqueue + immediately await the frame (still uses the PBO ring). */
  async convert(sourceTexture: WebGLTexture): Promise<GpuYuv420Frame> {
    const pending = this.enqueue(sourceTexture);
    return pending.read();
  }

  private async readSlot(slot: number, fence: WebGLSync): Promise<Uint8Array> {
    const gl = this.gl;
    await this.waitFence(fence);
    const pbo = this.pboSlots[slot]?.buffer;
    if (pbo === undefined) throw new Error(`gpuYuv420: PBO slot ${slot} missing`);
    const bytes = new Uint8Array(this.frameBytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.deleteSync(fence);
    return bytes;
  }

  /** Poll the fence without flushing; yields via MessageChannel between polls. */
  private async waitFence(fence: WebGLSync): Promise<void> {
    const gl = this.gl;
    const maxPolls = 1000;
    for (let poll = 0; poll < maxPolls; poll += 1) {
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return;
      if (status === gl.WAIT_FAILED) throw new Error('gpuYuv420: fence wait failed');
      await this.yieldFn();
    }
    this.fenceTimeouts += 1;
    // Last-resort blocking wait; still no gl.flush() here.
    gl.clientWaitSync(fence, 0, 1_000_000);
  }

  /**
   * Synchronous fallback: render and read straight into a CPU buffer with
   * `PIXEL_PACK_BUFFER` unbound (no fence / no PBO).
   */
  convertSync(sourceTexture: WebGLTexture): GpuYuv420Frame {
    if (this.disposed) throw new Error('gpuYuv420: converter disposed');
    const gl = this.gl;
    const state = this.drawPack(sourceTexture);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const bytes = new Uint8Array(this.frameBytes);
    gl.readPixels(0, 0, this.outWidth, this.outHeight, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    restoreGlState(gl, state);
    this.fallbackReads += 1;
    this.framesConverted += 1;
    return {
      bytes,
      format: this.format,
      width: this.width,
      height: this.height,
      slot: -1,
      usedPbo: false,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const slot of this.pboSlots) {
      gl.deleteBuffer(slot.buffer);
    }
    this.pboSlots.length = 0;
    gl.deleteFramebuffer(this.fbo);
    gl.deleteTexture(this.outTexture);
    gl.deleteProgram(this.program);
    if (this.vao !== null) gl.deleteVertexArray(this.vao);
  }
}

/** Human-readable WebGL renderer string for `BridgeInitResult.webglRenderer`. */
export function describeWebglRenderer(gl: WebGL2RenderingContext | null | undefined): string {
  if (!gl) return 'unavailable';
  try {
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugInfo) {
      const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) as unknown;
      if (typeof renderer === 'string' && renderer.length > 0) return renderer;
    }
    const renderer = gl.getParameter(gl.RENDERER) as unknown;
    return typeof renderer === 'string' && renderer.length > 0 ? renderer : 'unknown';
  } catch {
    return 'unknown';
  }
}

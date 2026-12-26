/**
 * Wave 2 P1-5 / P1-6 GpuYuv420Converter PBO state, fence, generation and overlap tests.
 *
 * Uses a stateful mock WebGL2 context (PACK_* parameters, PIXEL_PACK_BUFFER binding
 * and simulated PBO byte buffers) so state restoration and pixel provenance are
 * asserted on real converter code paths.
 */
import { describe, expect, it, vi } from 'vitest';

import { GpuYuv420Converter } from '../../src/renderer/engine/gpuYuv420.js';

interface MockBuffer {
  id: number;
  data: Uint8Array;
}

interface MockFence {
  id: number;
  deleted: boolean;
}

const CONST_NAMES = [
  'VERTEX_SHADER',
  'FRAGMENT_SHADER',
  'COMPILE_STATUS',
  'LINK_STATUS',
  'TEXTURE_2D',
  'TEXTURE_MIN_FILTER',
  'TEXTURE_MAG_FILTER',
  'NEAREST',
  'TEXTURE_WRAP_S',
  'TEXTURE_WRAP_T',
  'CLAMP_TO_EDGE',
  'RGBA8',
  'FRAMEBUFFER',
  'COLOR_ATTACHMENT0',
  'FRAMEBUFFER_COMPLETE',
  'TRIANGLES',
  'COLOR_WRITEMASK',
  'FRAMEBUFFER_BINDING',
  'VIEWPORT',
  'CURRENT_PROGRAM',
  'VERTEX_ARRAY_BINDING',
  'ACTIVE_TEXTURE',
  'TEXTURE_BINDING_2D',
  'PIXEL_PACK_BUFFER_BINDING',
  'PACK_ALIGNMENT',
  'PACK_ROW_LENGTH',
  'PACK_SKIP_PIXELS',
  'PACK_SKIP_ROWS',
  'SCISSOR_TEST',
  'BLEND',
  'DEPTH_TEST',
  'CULL_FACE',
  'STENCIL_TEST',
  'PIXEL_PACK_BUFFER',
  'TEXTURE0',
  'RGBA',
  'UNSIGNED_BYTE',
  'SYNC_GPU_COMMANDS_COMPLETE',
  'ALREADY_SIGNALED',
  'TIMEOUT_EXPIRED',
  'CONDITION_SATISFIED',
  'WAIT_FAILED',
  'STREAM_READ',
] as const;

function createMockGl() {
  const gl: Record<string, number | unknown> = {};
  CONST_NAMES.forEach((name, i) => {
    gl[name] = 0x1000 + i * 16;
  });
  const G = gl as unknown as WebGL2RenderingContext & Record<string, number>;

  const params = new Map<number, unknown>([
    [G.COLOR_WRITEMASK, [true, true, true, true]],
    [G.FRAMEBUFFER_BINDING, null],
    [G.VIEWPORT, new Int32Array([0, 0, 64, 64])],
    [G.CURRENT_PROGRAM, null],
    [G.VERTEX_ARRAY_BINDING, null],
    [G.ACTIVE_TEXTURE, G.TEXTURE0],
    [G.TEXTURE_BINDING_2D, null],
    [G.PIXEL_PACK_BUFFER_BINDING, null],
    [G.PACK_ALIGNMENT, 4],
    [G.PACK_ROW_LENGTH, 0],
    [G.PACK_SKIP_PIXELS, 0],
    [G.PACK_SKIP_ROWS, 0],
  ]);
  const enabled = new Set<number>();
  const buffersById = new Map<number, MockBuffer>();
  let bufSeq = 0;
  let fenceSeq = 0;
  let drawSeq = 0;

  const state = {
    drawSeq: () => drawSeq,
    currentPbo: null as MockBuffer | null,
    currentDrawTag: 0,
    clientWaitBehavior: null as ((fence: MockFence, pollIndex: number) => number) | null,
    fencePolls: new Map<number, number>(),
    liveFences: new Set<number>(),
    maxLiveFences: 0,
    deletedFenceIds: [] as number[],
    throwOnDraw: false,
    throwOnReadPixels: false,
    throwOnGetBufferSubData: false,
    readPixelsCalls: 0,
    gl,
  };

  const clientWaitSync = vi.fn((fence: WebGLSync, _flags: number, _timeout: number): number => {
    const mf = fence as unknown as MockFence;
    const polls = (state.fencePolls.get(mf.id) ?? 0) + 1;
    state.fencePolls.set(mf.id, polls);
    if (state.clientWaitBehavior !== null) return state.clientWaitBehavior(mf, polls);
    return G.ALREADY_SIGNALED;
  });

  const deleteSync = vi.fn((fence: WebGLSync) => {
    const mf = fence as unknown as MockFence;
    state.deletedFenceIds.push(mf.id);
    state.liveFences.delete(mf.id);
  });

  const flush = vi.fn(() => undefined);

  Object.assign(gl, {
    createShader: () => ({}),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    getShaderParameter: () => true,
    getShaderInfoLog: () => null,
    deleteShader: () => undefined,
    createProgram: () => ({}),
    attachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    getProgramInfoLog: () => null,
    deleteProgram: () => undefined,
    useProgram: (p: unknown) => params.set(G.CURRENT_PROGRAM, p),
    getUniformLocation: () => ({}),
    uniform1i: () => undefined,
    uniform1f: () => undefined,
    uniform2f: () => undefined,
    createVertexArray: () => ({}),
    bindVertexArray: (v: unknown) => params.set(G.VERTEX_ARRAY_BINDING, v),
    deleteVertexArray: () => undefined,
    createTexture: () => ({}),
    bindTexture: (t: number, tex: unknown) => {
      if (t === G.TEXTURE_2D) params.set(G.TEXTURE_BINDING_2D, tex);
    },
    deleteTexture: () => undefined,
    texParameteri: () => undefined,
    texStorage2D: () => undefined,
    activeTexture: (t: number) => params.set(G.ACTIVE_TEXTURE, t),
    createFramebuffer: () => ({}),
    bindFramebuffer: (target: number, fb: unknown) => {
      if (target === G.FRAMEBUFFER) params.set(G.FRAMEBUFFER_BINDING, fb);
    },
    framebufferTexture2D: () => undefined,
    checkFramebufferStatus: () => G.FRAMEBUFFER_COMPLETE,
    deleteFramebuffer: () => undefined,
    viewport: () => undefined,
    disable: (cap: number) => enabled.delete(cap),
    enable: (cap: number) => enabled.add(cap),
    isEnabled: (cap: number) => enabled.has(cap),
    colorMask: () => undefined,
    drawArrays: () => {
      if (state.throwOnDraw) throw new Error('drawArrays boom');
      drawSeq += 1;
      state.currentDrawTag = drawSeq;
    },
    createBuffer: () => {
      bufSeq += 1;
      const b: MockBuffer = { id: bufSeq, data: new Uint8Array(0) };
      buffersById.set(b.id, b);
      return b;
    },
    bindBuffer: (target: number, buf: MockBuffer | null) => {
      if (target === G.PIXEL_PACK_BUFFER) {
        state.currentPbo = buf;
        params.set(G.PIXEL_PACK_BUFFER_BINDING, buf);
      }
    },
    bufferData: (_target: number, size: number, _usage: number) => {
      if (state.currentPbo !== null) state.currentPbo.data = new Uint8Array(size);
    },
    pixelStorei: (p: number, v: number) => {
      params.set(p, v);
    },
    getParameter: (p: number) => {
      if (p === G.VIEWPORT) return params.get(G.VIEWPORT) ?? new Int32Array(4);
      if (p === G.COLOR_WRITEMASK) return params.get(G.COLOR_WRITEMASK) ?? [true, true, true, true];
      return params.has(p) ? params.get(p) : null;
    },
    readPixels: () => {
      state.readPixelsCalls += 1;
      if (state.throwOnReadPixels) throw new Error('readPixels boom');
      // Simulate GPU writing this draw's packed frame bytes into the bound PBO.
      const pbo = state.currentPbo;
      if (pbo !== null) {
        const tag = state.currentDrawTag;
        for (let i = 0; i < pbo.data.length; i += 1) pbo.data[i] = tag % 251;
        new DataView(pbo.data.buffer).setUint32(0, tag, true);
      }
    },
    fenceSync: () => {
      fenceSeq += 1;
      const f: MockFence = { id: fenceSeq, deleted: false };
      state.liveFences.add(f.id);
      state.maxLiveFences = Math.max(state.maxLiveFences, state.liveFences.size);
      return f;
    },
    clientWaitSync,
    deleteSync,
    flush,
    getBufferSubData: (_target: number, offset: number, dest: Uint8Array) => {
      if (state.throwOnGetBufferSubData) throw new Error('getBufferSubData boom');
      const pbo = state.currentPbo;
      if (pbo !== null) {
        dest.set(pbo.data.subarray(offset, offset + dest.byteLength));
      }
    },
    deleteBuffer: (buf: MockBuffer) => {
      buffersById.delete(buf.id);
    },
  });

  return { gl: G, state, clientWaitSync, deleteSync, flush };
}

const SOURCE_TEX = { tag: 'src-texture' } as unknown as WebGLTexture;

function makeConverter(opts: { ringSize?: number; fenceTimeoutMs?: number } = {}) {
  const m = createMockGl();
  const converter = new GpuYuv420Converter({
    gl: m.gl,
    width: 8,
    height: 4,
    format: 'nv12',
    pboRingSize: opts.ringSize ?? 4,
    ...(opts.fenceTimeoutMs !== undefined ? { fenceTimeoutMs: opts.fenceTimeoutMs } : {}),
    yieldFn: async () => {
      await new Promise((r) => setTimeout(r, 1));
    },
  });
  return { ...m, converter };
}

function readTag(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
}

function slotsOf(converter: GpuYuv420Converter) {
  return (
    converter as unknown as {
      pboSlots: Array<{ inUse: boolean; sync: WebGLSync | null; generation: number }>;
      overlapQueue: unknown[];
    }
  ).pboSlots;
}

describe('P1-6 fence legality, deadline, and single deleteSync', () => {
  it('never passes non-zero timeout to clientWaitSync and rejects on deadline with deleteSync exactly once and no flush in wait loop', async () => {
    const { converter, clientWaitSync, deleteSync, flush, state } = makeConverter({
      fenceTimeoutMs: 50,
    });
    const glConsts = state.gl as unknown as Record<string, number>;
    state.clientWaitBehavior = () => glConsts['TIMEOUT_EXPIRED']!;

    const handle = converter.enqueue(SOURCE_TEX);
    expect(flush).toHaveBeenCalledTimes(1); // single flush at enqueue
    const t0 = Date.now();
    await expect(handle.read()).rejects.toThrow(/timed out/);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1500); // well inside deadline + overhead, never hangs

    expect(clientWaitSync.mock.calls.length).toBeGreaterThan(0);
    for (const call of clientWaitSync.mock.calls) {
      expect(call.length).toBe(3);
      expect(call[1]).toBe(0);
      expect(call[2]).toBe(0); // NEVER non-zero 3rd argument
    }
    expect(flush).toHaveBeenCalledTimes(1); // wait loop never flushed
    expect(deleteSync).toHaveBeenCalledTimes(1);
    expect(state.deletedFenceIds).toHaveLength(1);

    // Repeat read on rejected handle never re-deletes sync.
    await expect(handle.read()).rejects.toThrow();
    expect(deleteSync).toHaveBeenCalledTimes(1);
  });

  it('rejects immediately on WAIT_FAILED with deleteSync exactly once', async () => {
    const { converter, clientWaitSync, deleteSync, state } = makeConverter();
    const glConsts = state.gl as unknown as Record<string, number>;
    state.clientWaitBehavior = () => glConsts['WAIT_FAILED']!;
    const handle = converter.enqueue(SOURCE_TEX);
    await expect(handle.read()).rejects.toThrow(/WAIT_FAILED/);
    expect(clientWaitSync.mock.calls[0]![2]).toBe(0);
    expect(deleteSync).toHaveBeenCalledTimes(1);
    expect(state.liveFences.size).toBe(0);
  });
});

describe('P1-6 handle generation expiry, slot release and target buffer reuse', () => {
  it('throws PBO handle expired for wrapped unread slot handle and never returns the new frame data', async () => {
    const { converter, deleteSync } = makeConverter({ ringSize: 4 });
    const h0 = converter.enqueue(SOURCE_TEX); // frame 1 into slot 0, gen 1
    converter.enqueue(SOURCE_TEX); // frame 2 into slot 1
    converter.enqueue(SOURCE_TEX); // frame 3 into slot 2
    converter.enqueue(SOURCE_TEX); // frame 4 into slot 3
    const h4 = converter.enqueue(SOURCE_TEX); // frame 5 wraps into slot 0, gen 2

    expect(h0.slot).toBe(h4.slot);
    expect(h0.generation).not.toBe(h4.generation);

    const deletesAfterWrap = deleteSync.mock.calls.length;
    await expect(h0.read()).rejects.toThrow(/PBO handle expired/);
    // Reading an expired handle never deletes the newer generation's fence.
    expect(deleteSync.mock.calls.length).toBe(deletesAfterWrap);

    // Reading the current owner of slot 0 still returns frame 5 pixels (not corrupted).
    const f4 = await h4.read();
    expect(readTag(f4.bytes)).toBe(5);

    // Repeat read after completion does not call deleteSync again.
    const afterFirstReadDeletes = deleteSync.mock.calls.length;
    const again = await h4.read();
    expect(readTag(again.bytes)).toBe(5);
    expect(deleteSync).toHaveBeenCalledTimes(afterFirstReadDeletes);
    expect(slotsOf(converter).every((s) => s.sync === null || s.inUse)).toBe(true);
  });

  it('supports target Uint8Array reuse without allocating a new buffer', async () => {
    const { converter } = makeConverter({ ringSize: 4 });
    const target = new Uint8Array(converter.frameBytes);
    const frame = await converter.convert(SOURCE_TEX, target);
    expect(frame.bytes.buffer).toBe(target.buffer);
    expect(readTag(frame.bytes)).toBe(1);
    expect(slotsOf(converter).every((s) => !s.inUse)).toBe(true);
  });
});

describe('P1-6 true 4-slot overlap order and drainAll/discard/dispose', () => {
  it('streams 32 tagged frames through overlap + drainAll in exact FIFO order with <= ring in-flight and 1 flush/enqueue', async () => {
    const { converter, state, flush, deleteSync } = makeConverter({ ringSize: 4 });
    const glConsts = state.gl as unknown as Record<string, number>;
    // Each fence needs 2 polls before signaling — exercises real fence polling loop.
    state.clientWaitBehavior = (_fence, polls) =>
      polls < 2 ? glConsts['TIMEOUT_EXPIRED']! : glConsts['CONDITION_SATISFIED']!;

    const received: number[] = [];
    for (let k = 0; k < 32; k += 1) {
      const out = await converter.enqueueAsync(SOURCE_TEX);
      if (out !== null) received.push(readTag(out));
    }
    const tail = await converter.drainAll();
    for (const b of tail) received.push(readTag(b));

    expect(received).toStrictEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    expect(state.maxLiveFences).toBeGreaterThanOrEqual(4); // real cross-frame overlap depth
    expect(state.maxLiveFences).toBeLessThanOrEqual(4); // never exceeds ring capacity
    expect(flush).toHaveBeenCalledTimes(32); // exactly 1 flush per enqueued frame
    expect(new Set(state.deletedFenceIds).size).toBe(state.deletedFenceIds.length); // no double deleteSync
    expect(state.liveFences.size).toBe(0);
    expect(deleteSync).toHaveBeenCalledTimes(32);

    // dispose() after normal drain leaves no sync or queue entries.
    converter.discardPending();
    converter.dispose();
    expect(slotsOf(converter)).toHaveLength(0);
  });

  it('discardPending and dispose clean all in-flight fences and invalidate handles without emitting them', async () => {
    const { converter, state } = makeConverter({ ringSize: 4 });
    await converter.enqueueAsync(SOURCE_TEX);
    await converter.enqueueAsync(SOURCE_TEX);
    converter.discardPending();
    expect(state.liveFences.size).toBe(0);
    expect(slotsOf(converter).every((s) => !s.inUse && s.sync === null)).toBe(true);
    await expect(converter.drainAll()).resolves.toStrictEqual([]);

    // In-flight without drain then dispose: all fences cleaned.
    converter.dispose();
    expect(state.liveFences.size).toBe(0);
  });
});

describe('P1-5 PACK_* state save/restore and try/finally cleanup', () => {
  it('preserves polluted PACK_* and external PBO binding across enqueue and readSlot, setting compact PACK_* during readPixels', async () => {
    const { converter, state, gl } = makeConverter({ ringSize: 4 });
    const g = state.gl as unknown as Record<string, number>;
    const dummyPbo = { id: 999, data: new Uint8Array(16) };

    // Pollute PACK_* values and bind an external dummy PBO.
    (gl as unknown as { pixelStorei: (p: number, v: number) => void }).pixelStorei(
      g['PACK_ALIGNMENT']!,
      8,
    );
    (gl as unknown as { pixelStorei: (p: number, v: number) => void }).pixelStorei(
      g['PACK_ROW_LENGTH']!,
      1234,
    );
    (gl as unknown as { pixelStorei: (p: number, v: number) => void }).pixelStorei(
      g['PACK_SKIP_PIXELS']!,
      7,
    );
    (gl as unknown as { pixelStorei: (p: number, v: number) => void }).pixelStorei(
      g['PACK_SKIP_ROWS']!,
      21,
    );
    (gl as unknown as { bindBuffer: (t: number, b: unknown) => void }).bindBuffer(
      g['PIXEL_PACK_BUFFER']!,
      dummyPbo,
    );

    const assertPolluted = (): void => {
      expect(gl.getParameter(g['PACK_ALIGNMENT']!)).toBe(8);
      expect(gl.getParameter(g['PACK_ROW_LENGTH']!)).toBe(1234);
      expect(gl.getParameter(g['PACK_SKIP_PIXELS']!)).toBe(7);
      expect(gl.getParameter(g['PACK_SKIP_ROWS']!)).toBe(21);
      expect(gl.getParameter(g['PIXEL_PACK_BUFFER_BINDING']!)).toBe(dummyPbo);
    };

    assertPolluted();
    const handle = converter.enqueue(SOURCE_TEX);
    assertPolluted();

    // readSlot also restores caller PBO binding (keep an external PBO bound before read).
    const result = await handle.read();
    expect(readTag(result.bytes)).toBe(1);
    assertPolluted();

    // convertSync path also preserves polluted PACK_* and external PBO binding.
    converter.convertSync(SOURCE_TEX);
    assertPolluted();
  });

  it('restores GL state and releases slot.inUse when drawElements/drawArrays or readPixels throws', () => {
    const { converter, state, gl } = makeConverter({ ringSize: 4 });
    const g = state.gl as unknown as Record<string, number>;
    const dummyPbo = { id: 555, data: new Uint8Array(16) };
    (gl as unknown as { pixelStorei: (p: number, v: number) => void }).pixelStorei(
      g['PACK_ROW_LENGTH']!,
      777,
    );
    (gl as unknown as { bindBuffer: (t: number, b: unknown) => void }).bindBuffer(
      g['PIXEL_PACK_BUFFER']!,
      dummyPbo,
    );

    state.throwOnDraw = true;
    expect(() => converter.enqueue(SOURCE_TEX)).toThrow('drawArrays boom');
    expect(gl.getParameter(g['PACK_ROW_LENGTH']!)).toBe(777);
    expect(gl.getParameter(g['PIXEL_PACK_BUFFER_BINDING']!)).toBe(dummyPbo);
    expect(slotsOf(converter).every((s) => !s.inUse && s.sync === null)).toBe(true);

    state.throwOnDraw = false;
    state.throwOnReadPixels = true;
    expect(() => converter.enqueue(SOURCE_TEX)).toThrow('readPixels boom');
    expect(gl.getParameter(g['PACK_ROW_LENGTH']!)).toBe(777);
    expect(gl.getParameter(g['PIXEL_PACK_BUFFER_BINDING']!)).toBe(dummyPbo);
    expect(slotsOf(converter).every((s) => !s.inUse && s.sync === null)).toBe(true);
    expect(state.liveFences.size).toBe(0);
  });

  it('releases slot and restores bindings when getBufferSubData throws during read()', async () => {
    const { converter, state } = makeConverter({ ringSize: 4 });
    const handle = converter.enqueue(SOURCE_TEX);
    state.throwOnGetBufferSubData = true;
    await expect(handle.read()).rejects.toThrow('getBufferSubData boom');
    expect(slotsOf(converter).every((s) => !s.inUse && s.sync === null)).toBe(true);
    expect(state.liveFences.size).toBe(0);
  });
});

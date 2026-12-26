/**
 * `P1-19` compositor tab-capture frame source for `renderToEnd` (`bridge` pipeline).
 *
 * B's dialogue box, nameplate, telop, letterbox and emotion icon live in the DOM
 * `StoryOverlay` layer (`#ui-overlay-root`), NOT inside the PIXI WebGL stage. A raw
 * `renderer.render(app.stage, captureRT)` therefore omits subtitles while `cdp-jpeg`
 * (`Page.captureScreenshot`) includes them. Using `getDisplayMedia` tab capture pulls
 * Chromium's composited page (DOM overlay + WebGL canvas together, upright, origin-clean
 * so 2D `getImageData` never taints) without per-frame CDP `Page.captureScreenshot`
 * JPEG/base64 roundtrips, and delivers `VideoFrame`s via `MediaStreamTrackProcessor`.
 *
 * - Frame freshness: waits `rafCount` animation frames after caller's draw/commit,
 *   then reads `VideoFrame`s until `timestamp > lastTimestamp` (discarding & closing
 *   stale frames), with per-frame timeout, `AbortSignal` immediate cancel and a
 *   stale-frame cap. Every non-retained `VideoFrame` is `.close()`d and the retained
 *   one is closed in `finally`.
 * - Pixel format: draws into a 2D canvas at exact `(width, height)`, reads RGBA and
 *   converts with injected `convertToI420` (B's `rgbaToI420` — BT.709 TV range).
 * - Cleanup: `stop()`/`abort()` are idempotent, cancel the reader, stop every video
 *   track, remove signal listeners, clear timers and release canvas backing store.
 */

/** Module-load-captured real timers (immune to page fake timers during export). */
const NATIVE_SET_TIMEOUT: typeof setTimeout | undefined =
  typeof setTimeout === 'function' ? setTimeout.bind(globalThis) : undefined;
const NATIVE_CLEAR_TIMEOUT: typeof clearTimeout | undefined =
  typeof clearTimeout === 'function' ? clearTimeout.bind(globalThis) : undefined;
const NATIVE_NOW_MS: () => number =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now.bind(performance)
    : Date.now.bind(Date);

export interface TabDisplayVideoFrameLike {
  readonly timestamp: number;
  close(): void;
}

export interface TabDisplayTrackLike {
  stop(): void;
  getSettings?(): { width?: number; height?: number; frameRate?: number; displaySurface?: string };
}

export interface TabDisplayStreamLike {
  getVideoTracks(): readonly TabDisplayTrackLike[];
}

export interface TabDisplayReaderLike {
  read(): Promise<{ done: boolean; value?: TabDisplayVideoFrameLike }>;
  cancel(reason?: unknown): Promise<unknown>;
}

export interface TabDisplayProcessorLike {
  readable: { getReader(): TabDisplayReaderLike };
}

export interface TabDisplayCanvas2dLike {
  drawImage(frame: TabDisplayVideoFrameLike, dx: number, dy: number, dw: number, dh: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
}

export interface TabDisplayCanvasHandle {
  ctx: TabDisplayCanvas2dLike;
  cleanup?: () => void;
}

export interface TabDisplayTrackInfo {
  width?: number;
  height?: number;
  frameRate?: number;
  displaySurface?: string;
}

export interface TabDisplayFrameSourceOptions {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly signal?: AbortSignal;
  readonly convertToI420: (rgba: Uint8Array) => Uint8Array;
  readonly getDisplayMedia?: (constraints: unknown) => Promise<TabDisplayStreamLike>;
  readonly createProcessor?: (track: TabDisplayTrackLike) => TabDisplayProcessorLike;
  readonly createCanvas2d?: (width: number, height: number) => TabDisplayCanvasHandle;
  /** Injectable animation-frame wait (default real rAF with 250 ms macrotask fallback). */
  readonly requestFrame?: (signal: AbortSignal) => Promise<void>;
  readonly rafCount?: number;
  readonly frameTimeoutMs?: number;
  readonly maxStaleReads?: number;
}

export const TAB_DISPLAY_DEFAULT_TIMEOUT_MS = 5_000;
export const TAB_DISPLAY_DEFAULT_MAX_STALE_READS = 64;

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(
    typeof reason === 'string' && reason !== '' ? reason : 'TabDisplayFrameSource aborted',
  );
}

export class TabDisplayFrameSource {
  private readonly width: number;
  private readonly height: number;
  private readonly fps: number;
  private readonly convertToI420: (rgba: Uint8Array) => Uint8Array;
  private readonly rafCount: number;
  private readonly frameTimeoutMs: number;
  private readonly maxStaleReads: number;
  private readonly externalSignal: AbortSignal | undefined;
  private readonly internalController = new AbortController();

  private readonly getDisplayMediaImpl: (constraints: unknown) => Promise<TabDisplayStreamLike>;
  private readonly createProcessorImpl: (track: TabDisplayTrackLike) => TabDisplayProcessorLike;
  private readonly createCanvas2dImpl: (width: number, height: number) => TabDisplayCanvasHandle;
  private readonly requestFrameImpl: (signal: AbortSignal) => Promise<void>;

  private startPromise: Promise<void> | null = null;
  private stream: TabDisplayStreamLike | null = null;
  private reader: TabDisplayReaderLike | null = null;
  private canvasHandle: TabDisplayCanvasHandle | null = null;
  private ctx: TabDisplayCanvas2dLike | null = null;
  private lastTimestamp = -1;
  private stopped = false;
  private cachedTrackInfo: TabDisplayTrackInfo | null = null;

  constructor(options: TabDisplayFrameSourceOptions) {
    if (
      !(options.width > 0 && options.height > 0) ||
      options.width % 2 !== 0 ||
      options.height % 2 !== 0
    ) {
      throw new RangeError(
        `TabDisplayFrameSource requires positive even dimensions (got ${options.width}x${options.height})`,
      );
    }
    this.width = options.width;
    this.height = options.height;
    this.fps = Math.max(1, Math.floor(options.fps));
    this.convertToI420 = options.convertToI420;
    this.externalSignal = options.signal;
    this.rafCount = Math.max(0, Math.floor(options.rafCount ?? 2));
    this.frameTimeoutMs = Math.max(100, options.frameTimeoutMs ?? TAB_DISPLAY_DEFAULT_TIMEOUT_MS);
    this.maxStaleReads = Math.max(
      1,
      Math.floor(options.maxStaleReads ?? TAB_DISPLAY_DEFAULT_MAX_STALE_READS),
    );

    this.getDisplayMediaImpl = options.getDisplayMedia ?? defaultGetDisplayMedia;
    this.createProcessorImpl = options.createProcessor ?? defaultCreateProcessor;
    this.createCanvas2dImpl = options.createCanvas2d ?? defaultCreateCanvas2d;
    this.requestFrameImpl =
      options.requestFrame ?? ((signal) => defaultRequestAnimationFrame(signal, 250));

    if (this.externalSignal !== undefined) {
      if (this.externalSignal.aborted) {
        this.internalController.abort(this.externalSignal.reason);
      } else {
        this.externalSignal.addEventListener('abort', this.onExternalAbort, { once: true });
      }
    }
  }

  private readonly onExternalAbort = (): void => {
    if (!this.internalController.signal.aborted) {
      this.internalController.abort(this.externalSignal?.reason);
    }
    void this.stop();
  };

  get trackInfo(): TabDisplayTrackInfo | null {
    return this.cachedTrackInfo === null ? null : { ...this.cachedTrackInfo };
  }

  private assertNotAborted(): void {
    const sig = this.internalController.signal;
    if (sig.aborted || this.stopped) {
      throw abortError(sig.reason);
    }
  }

  start(): Promise<void> {
    if (this.startPromise === null) {
      this.startPromise = this.doStart().catch(async (err: unknown) => {
        await this.stop();
        throw err;
      });
    }
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.assertNotAborted();
    const constraints: unknown = {
      video: {
        width: { ideal: this.width, max: this.width },
        height: { ideal: this.height, max: this.height },
        frameRate: { ideal: Math.max(60, this.fps), max: 60 },
        displaySurface: 'browser',
      },
      audio: false,
      preferCurrentTab: true,
    };

    const stream = await this.getDisplayMediaImpl(constraints);
    if (this.stopped || this.internalController.signal.aborted) {
      for (const t of stream.getVideoTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      throw abortError(this.internalController.signal.reason);
    }
    const tracks = stream.getVideoTracks();
    const track = tracks[0];
    if (track === undefined) {
      for (const t of tracks) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      throw new Error('TabDisplayFrameSource: getDisplayMedia returned no video track');
    }

    this.stream = stream;
    const settings = track.getSettings?.() ?? {};
    this.cachedTrackInfo = {
      ...(typeof settings.width === 'number' ? { width: settings.width } : {}),
      ...(typeof settings.height === 'number' ? { height: settings.height } : {}),
      ...(typeof settings.frameRate === 'number' ? { frameRate: settings.frameRate } : {}),
      ...(typeof settings.displaySurface === 'string'
        ? { displaySurface: settings.displaySurface }
        : {}),
    };

    try {
      const processor = this.createProcessorImpl(track);
      this.reader = processor.readable.getReader();
      const handle = this.createCanvas2dImpl(this.width, this.height);
      this.canvasHandle = handle;
      this.ctx = handle.ctx;
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  /** Capture one fresh compositor frame and convert to packed I420 bytes. */
  async captureFrame(): Promise<Uint8Array> {
    await this.start();
    this.assertNotAborted();

    const signal = this.internalController.signal;
    for (let i = 0; i < this.rafCount; i += 1) {
      await this.requestFrameImpl(signal);
      this.assertNotAborted();
    }

    const reader = this.reader;
    const ctx = this.ctx;
    if (reader === null || ctx === null) throw new Error('TabDisplayFrameSource: not initialized');

    const deadline = NATIVE_NOW_MS() + this.frameTimeoutMs;
    let staleCount = 0;

    while (true) {
      this.assertNotAborted();
      const remaining = Math.max(50, Math.floor(deadline - NATIVE_NOW_MS()));
      const item = await this.readWithDeadline(reader, signal, remaining);
      if (item.done || item.value === undefined) {
        throw new Error('TabDisplayFrameSource: capture track ended unexpectedly');
      }
      const frame = item.value;
      const ts =
        typeof frame.timestamp === 'number' && Number.isFinite(frame.timestamp)
          ? frame.timestamp
          : 0;

      if (ts > this.lastTimestamp) {
        this.lastTimestamp = ts;
        try {
          ctx.drawImage(frame, 0, 0, this.width, this.height);
          const img = ctx.getImageData(0, 0, this.width, this.height).data;
          const rgba = new Uint8Array(img.buffer, img.byteOffset, img.byteLength);
          const i420 = this.convertToI420(rgba);
          if (i420.byteLength !== (this.width * this.height * 3) / 2) {
            throw new Error(
              `TabDisplayFrameSource: convertToI420 returned ${i420.byteLength} bytes (expected ${(this.width * this.height * 3) / 2})`,
            );
          }
          return i420;
        } finally {
          try {
            frame.close();
          } catch {
            // ignore close error on already-closed frame
          }
        }
      }

      // Stale frame (timestamp <= last accepted): always close it before next read.
      try {
        frame.close();
      } catch {
        // ignore
      }
      staleCount += 1;
      if (staleCount > this.maxStaleReads) {
        throw new Error(
          `TabDisplayFrameSource: exceeded max stale VideoFrames (${this.maxStaleReads}) without fresh timestamp`,
        );
      }
      if (NATIVE_NOW_MS() >= deadline) {
        throw new Error(
          `TabDisplayFrameSource: timed out waiting for fresh VideoFrame after ${this.frameTimeoutMs} ms`,
        );
      }
      if (staleCount % 4 === 0) {
        await this.requestFrameImpl(signal);
      }
    }
  }

  private readWithDeadline(
    reader: TabDisplayReaderLike,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ done: boolean; value?: TabDisplayVideoFrameLike }> {
    if (signal.aborted) return Promise.reject(abortError(signal.reason));
    if (NATIVE_SET_TIMEOUT === undefined || NATIVE_CLEAR_TIMEOUT === undefined)
      return reader.read();

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
        NATIVE_CLEAR_TIMEOUT?.(timer);
      };
      const timer = NATIVE_SET_TIMEOUT(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`TabDisplayFrameSource: VideoFrame read timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortError(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (item) => {
          if (settled) {
            // Late frame after abort/timeout: close it so it never leaks GPU memory.
            if (item.value !== undefined) {
              try {
                item.value.close();
              } catch {
                // ignore
              }
            }
            return;
          }
          settled = true;
          cleanup();
          resolve(item);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  /** Idempotent non-throwing cleanup: cancels reader, stops tracks, releases canvas. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.externalSignal?.removeEventListener('abort', this.onExternalAbort);
    if (!this.internalController.signal.aborted) {
      this.internalController.abort(new Error('TabDisplayFrameSource stopped'));
    }

    const reader = this.reader;
    this.reader = null;
    if (reader !== null) {
      try {
        await reader.cancel('TabDisplayFrameSource stopped');
      } catch {
        // ignore cancel rejection
      }
    }

    const stream = this.stream;
    this.stream = null;
    if (stream !== null) {
      for (const t of stream.getVideoTracks()) {
        try {
          t.stop();
        } catch {
          // ignore track stop error
        }
      }
    }

    this.ctx = null;
    const handle = this.canvasHandle;
    this.canvasHandle = null;
    if (handle?.cleanup !== undefined) {
      try {
        handle.cleanup();
      } catch {
        // ignore
      }
    }
  }

  async abort(reason?: string): Promise<void> {
    if (!this.internalController.signal.aborted) {
      this.internalController.abort(abortError(reason));
    }
    await this.stop();
  }
}

async function defaultGetDisplayMedia(constraints: unknown): Promise<TabDisplayStreamLike> {
  const nav = (globalThis as unknown as { navigator?: Navigator }).navigator;
  const mediaDevices = nav?.mediaDevices;
  if (mediaDevices === undefined || typeof mediaDevices.getDisplayMedia !== 'function') {
    throw new Error('TabDisplayFrameSource: navigator.mediaDevices.getDisplayMedia is unavailable');
  }
  const stream = await mediaDevices.getDisplayMedia(constraints as DisplayMediaStreamOptions);
  return stream as unknown as TabDisplayStreamLike;
}

function defaultCreateProcessor(track: TabDisplayTrackLike): TabDisplayProcessorLike {
  const ctor = (
    globalThis as unknown as {
      MediaStreamTrackProcessor?: new (init: { track: unknown }) => TabDisplayProcessorLike;
    }
  ).MediaStreamTrackProcessor;
  if (ctor === undefined) {
    throw new Error('TabDisplayFrameSource: MediaStreamTrackProcessor is unavailable');
  }
  return new ctor({ track });
}

function defaultCreateCanvas2d(width: number, height: number): TabDisplayCanvasHandle {
  const doc = (globalThis as unknown as { document?: Document }).document;
  if (doc === undefined) throw new Error('TabDisplayFrameSource: document is unavailable');
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx === null) throw new Error('TabDisplayFrameSource: 2D canvas context unavailable');
  return {
    ctx: ctx as unknown as TabDisplayCanvas2dLike,
    cleanup: (): void => {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

function defaultRequestAnimationFrame(signal: AbortSignal, fallbackMs: number): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal.reason));
  const scope = globalThis as unknown as {
    requestAnimationFrame?: (cb: (time: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  if (scope.requestAnimationFrame === undefined || NATIVE_SET_TIMEOUT === undefined) {
    return new Promise((resolve, reject) => {
      const timer = NATIVE_SET_TIMEOUT?.(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, 16);
      const onAbort = (): void => {
        if (NATIVE_CLEAR_TIMEOUT !== undefined && timer !== undefined) NATIVE_CLEAR_TIMEOUT(timer);
        reject(abortError(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const handles: {
      timer: ReturnType<typeof setTimeout> | undefined;
      raf: number | undefined;
    } = { timer: undefined, raf: undefined };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError(signal.reason));
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
      if (handles.timer !== undefined && NATIVE_CLEAR_TIMEOUT !== undefined) {
        NATIVE_CLEAR_TIMEOUT(handles.timer);
      }
      if (handles.raf !== undefined && scope.cancelAnimationFrame !== undefined) {
        scope.cancelAnimationFrame(handles.raf);
      }
    };
    handles.timer = NATIVE_SET_TIMEOUT(() => {
      // Fallback when rAF is throttled: proceed to reader (never hang export on rAF).
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (handles.raf !== undefined && scope.cancelAnimationFrame !== undefined) {
        scope.cancelAnimationFrame(handles.raf);
      }
      resolve();
    }, fallbackMs);
    handles.raf = scope.requestAnimationFrame?.(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

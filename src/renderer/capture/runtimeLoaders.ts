/**
 * Optional runtime asset loaders (classic scripts + FontFace).
 *
 * Every loader resolves `false` instead of throwing when the DOM, the URL or
 * the global is missing — the renderer must keep running without the
 * proprietary Cubism 2.1 SDK (placeholder portraits take over).
 *
 * Kept separate from `bridgeClient.ts` so the binary framing module stays
 * DOM-type-free and importable from Node unit tests.
 */
import { NATIVE_SET_TIMEOUT } from './nativeTimers.js';

export interface BootGlobalState {
  cubism2SdkUrl?: string;
  cubism2Status?: 'loaded' | 'missing' | 'pending';
}

function bootState(): BootGlobalState | undefined {
  return (globalThis as { __BANDORI_BOOT__?: BootGlobalState }).__BANDORI_BOOT__;
}

/** True when the Cubism 2.1 SDK global (`window.Live2D`) is present. */
export function isCubism2SdkLoaded(): boolean {
  return typeof (globalThis as { Live2D?: unknown }).Live2D !== 'undefined';
}

/** True when the Cubism 4 Core global (`window.Live2DCubismCore`) is present. */
export function isCubism4SdkLoaded(): boolean {
  return typeof (globalThis as { Live2DCubismCore?: unknown }).Live2DCubismCore !== 'undefined';
}

export interface OptionalScriptOptions {
  readonly globalCheck?: () => boolean;
  readonly timeoutMs?: number;
  readonly id?: string;
}

/**
 * Load an optional classic script (e.g. `live2d.min.js`). Resolves `true` on
 * load, `false` on missing URL / load error / timeout. Never rejects.
 */
export function loadOptionalScript(
  url: string | undefined,
  options: OptionalScriptOptions = {},
): Promise<boolean> {
  const check = options.globalCheck ?? (() => false);
  if (check()) return Promise.resolve(true);
  if (!url || typeof document === 'undefined') return Promise.resolve(false);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const sdkId = options.id ?? 'live2d';
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (loaded: boolean) => {
      if (settled) return;
      settled = true;
      resolve(loaded);
    };
    try {
      const existing = document.querySelector<HTMLScriptElement>(
        `script[data-bandori-sdk="${sdkId}"]`,
      );
      const script = existing ?? document.createElement('script');
      if (existing === null) {
        script.dataset.bandoriSdk = sdkId;
        script.async = true;
        script.src = url;
        script.addEventListener('load', () => finish(check()));
        script.addEventListener('error', () => {
          script.dataset.bandoriFailed = 'true';
          finish(false);
        });
        document.head.appendChild(script);
      } else if (existing.dataset.bandoriFailed === 'true') {
        finish(false);
      } else {
        script.addEventListener('load', () => finish(check()));
        script.addEventListener('error', () => finish(false));
      }
      if (NATIVE_SET_TIMEOUT !== undefined) {
        NATIVE_SET_TIMEOUT(() => finish(check()), timeoutMs);
      }
    } catch {
      finish(false);
    }
  });
}

/** Load the Cubism 2.1 SDK from the host-injected runtime path (optional). */
export async function loadCubism2Sdk(url?: string): Promise<boolean> {
  const boot = bootState();
  const candidate = url ?? boot?.cubism2SdkUrl;
  const loaded = await loadOptionalScript(candidate, {
    globalCheck: isCubism2SdkLoaded,
    id: 'live2d-cubism2',
  });
  if (boot !== undefined) {
    boot.cubism2Status = loaded ? 'loaded' : 'missing';
  }
  return loaded;
}

/** Load the optional Cubism 4 Core SDK (never required for Cubism 2.1). */
export async function loadCubism4Sdk(url?: string): Promise<boolean> {
  if (!url) return isCubism4SdkLoaded();
  return loadOptionalScript(url, { globalCheck: isCubism4SdkLoaded, id: 'live2d-cubism4' });
}

/** Register the SIL OFL UI font via the FontFace API (optional). */
export async function loadUiFont(
  url: string | undefined,
  family = 'JiangChengYuanTi 500W',
): Promise<boolean> {
  if (!url || typeof FontFace === 'undefined' || typeof document === 'undefined') return false;
  try {
    const face = new FontFace(family, `url(${JSON.stringify(url)})`);
    await face.load();
    document.fonts.add(face);
    return true;
  } catch {
    return false;
  }
}

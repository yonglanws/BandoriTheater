/**
 * Module-load-captured real timers (immune to the 60 Hz VirtualClock).
 * DOM-free so both the bridge client and runtime loaders can import it.
 */

/** The real `setTimeout`, captured before any fake-timer installation. */
export const NATIVE_SET_TIMEOUT: typeof setTimeout | undefined =
  typeof setTimeout === 'function' ? setTimeout.bind(globalThis) : undefined;

/** Sleep using the real timer (never the virtual clock). */
export function nativeSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (NATIVE_SET_TIMEOUT !== undefined) NATIVE_SET_TIMEOUT(resolve, Math.max(0, ms));
    else resolve();
  });
}

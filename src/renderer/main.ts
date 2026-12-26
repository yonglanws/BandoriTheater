/**
 * BandoriTheater renderer bootstrap.
 *
 * Creates the PixiJS 7 application (WebGL2, frame-stepped — the shared ticker
 * is stopped), instantiates the deterministic `StoryPlayer`, and installs the
 * `window.__BANDORI_THEATER__` controller contract for the host.
 *
 * The proprietary Live2D SDK is never bundled: `StoryPlayer.init()` loads
 * `BridgeInitOptions.cubism2SdkUrl` at runtime (optional, failure-tolerant).
 */
import '@pixi/unsafe-eval';
import { Application } from 'pixi.js';
import {
  createTheaterBridge,
  installTheaterBridge,
  type RenderDriver,
} from './capture/bridgeClient.js';
import type { LipSyncTrackData } from '../common/rustTypes.js';
import { StoryPlayer } from './player.js';
import './theme/bandoriTheme.css';

interface BootGlobal {
  __BANDORI_BOOT__?: {
    cubism2SdkUrl?: string;
    cubism2Status?: 'loaded' | 'missing' | 'pending';
  };
  __BANDORI_READY__?: boolean;
}

function readBootGlobal(): BootGlobal {
  return globalThis as unknown as BootGlobal;
}

function createPixiApplication(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): Application {
  const app = new Application({
    view: canvas,
    width,
    height,
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  // Frame-stepped capture only: never let PixiJS's rAF ticker advance state.
  app.ticker.autoStart = false;
  app.ticker.stop();
  return app;
}

export async function boot(): Promise<void> {
  const host = document.getElementById('pixi-canvas-host');
  const overlayRoot = document.getElementById('ui-overlay-root');
  const bootStatus = document.getElementById('boot-status');
  if (host === null || overlayRoot === null) {
    throw new Error('BandoriTheater: boot DOM (#pixi-canvas-host / #ui-overlay-root) is missing');
  }

  const canvas = document.createElement('canvas');
  canvas.id = 'bandori-stage-canvas';
  host.appendChild(canvas);

  const initialWidth = Math.max(320, Math.min(1920, window.innerWidth || 1280));
  const initialHeight = Math.max(180, Math.round((initialWidth * 9) / 16));
  const app = createPixiApplication(canvas, initialWidth, initialHeight);

  const player = new StoryPlayer({ app, overlayRoot });
  const driver: RenderDriver = player;
  const bridge = installTheaterBridge(createTheaterBridge(driver));
  (
    globalThis as unknown as {
      __BANDORI_THEATER_AUDIO__?: {
        setVoiceEnvelopes: (envelopes: Record<string, { fps: number; rms: number[] }>) => void;
        setVoiceTracks: (tracks: Record<string, LipSyncTrackData>) => void;
      };
    }
  ).__BANDORI_THEATER_AUDIO__ = {
    setVoiceEnvelopes: (envelopes) => player.setVoiceEnvelopes(envelopes),
    setVoiceTracks: (tracks) => player.setVoiceTracks(tracks),
  };
  readBootGlobal().__BANDORI_READY__ = true;

  // Clean-video toggle (H) for interactive preview builds.
  window.addEventListener('keydown', (event) => {
    if (event.key === 'h' || event.key === 'H') {
      player.toggleCleanVideo();
    }
  });

  // Hide the boot splash; the host drives init()/loadStory() through the bridge.
  if (bootStatus !== null) {
    bootStatus.dataset.hidden = 'true';
  }
  document.documentElement.dataset.bandoriReady = 'true';
  document.documentElement.dataset.bandoriBridgeVersion = bridge.version;
}

void boot().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const bootStatus = document.getElementById('boot-status');
  if (bootStatus !== null) {
    bootStatus.textContent = `BandoriTheater boot failed: ${message}`;
    bootStatus.dataset.hidden = 'false';
  }
  console.error('[BandoriTheater] boot failed', error);
});

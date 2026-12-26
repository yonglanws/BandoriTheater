#!/usr/bin/env node
/**
 * `P1-19` bridge pipeline real A/B & cancellation self-check.
 *
 * Runs `createExportBridgeAdapter` against a REAL Chromium binary (discovered by
 * `DirectChromiumBrowser.launch` — Playwright cache full Chromium / system Chrome),
 * SwiftShader WebGL (`video.encoder: 'cpu'` selects SwiftShader flags + software x264),
 * the REAL release `bandori-export-napi.node` pipe API (`openPipeSession`,
 * `writePipeFrameAsync`, `finishPipeSessionAsync`, `abortPipeSession`), and real
 * FFmpeg/FFprobe (`D:\ffmpeg\bin` prepended to PATH).
 *
 * - Stories use ONLY offline-cached Live2D bundles, background PNGs, BGM MP3s and SE MP3s
 *   in repo `cache/` (preflight asserts every file exists on disk before running) and
 *   must pass `StoryScriptSchema` (`parseStoryScript`) and `lintStoryScript` with 0 errors.
 * - TTS uses default `config.tts.provider = 'none'` (`TtsClient.enabled === false`): NO
 *   real human voice synthesis is claimed; B's built-in disabled-TTS duration/mouth
 *   fallback runs identically on both pipelines. BGM and SE are real cached MP3 audio.
 * - `bridge` default remains `'cdp-jpeg'`: pair 11's `cdp` side explicitly runs with NO
 *   `pipelineMode` dep and env unset to prove default selection on a real browser; pair 12
 *   exercises the real `BANDORI_RENDER_PIPELINE` env switch sequentially with cleanup.
 *
 * Artifacts live ONLY under `os.tmpdir()/bandori-bridge-ab-*`. Large MP4/PCM files are
 * removed after their metrics are measured. Extracted PNGs and `ab-summary.json` stay in
 * the temp root until the caller inspects them and deletes the directory (path printed).
 *
 * Usage:
 *   node scripts/verify-bridge-ab.mjs [--only pair01,pair02] [--skip-cancels] [--keep-mp4]
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(REPO_ROOT);
process.env.PATH = ['D:\\ffmpeg\\bin', process.env.PATH ?? ''].join(path.delimiter);
const origPipelineEnv = process.env.BANDORI_RENDER_PIPELINE;
const origFfmpegPathEnv = process.env.BANDORI_FFMPEG_PATH;
delete process.env.BANDORI_RENDER_PIPELINE;
const preferredFfmpeg = 'D:\\ffmpeg\\bin\\ffmpeg.exe';
if (existsSync(preferredFfmpeg)) process.env.BANDORI_FFMPEG_PATH = preferredFfmpeg;

const argv = process.argv.slice(2);
const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const ONLY = argVal('--only')
  ? new Set(
      argVal('--only')
        .split(',')
        .map((s) => s.trim()),
    )
  : null;
const SKIP_CANCELS = argv.includes('--skip-cancels');
const PREFLIGHT_ONLY = argv.includes('--preflight-only');
const KEEP_MP4 = argv.includes('--keep-mp4');

const load = (rel) => import(pathToFileURL(path.join(REPO_ROOT, rel)).href);

const { BandoriConfigSchema } = await load('out-host/common/configSchema.js');
const { parseStoryScript } = await load('out-host/common/storySchema.js');
const { storyStepsForVideoFrame, storyFrameForVideoFrame, framesForSeconds, storyMillis } =
  await load('out-host/common/timing.js');
const { sayDurationFrames } = await load('out-host/common/sayTiming.js');
const { createExportBridgeAdapter } = await load('out-host/host/export/adapter.js');
const { DirectChromiumBrowser } = await load('out-host/host/pool/chromiumLauncher.js');
const { createRustExporter } = await load('out-host/host/export/rustExporter.js');
const { resolveFfmpeg } = await load('out-host/host/export/ffmpeg.js');
const { lintStoryScript } = await load('out-host/host/ai/bandoriLinter.js');

const ffmpegInfo = resolveFfmpeg();
if (ffmpegInfo === null) throw new Error('FFmpeg binary not found (resolveFfmpeg returned null)');
const FFMPEG = ffmpegInfo.path;
const siblingProbe = path.join(
  path.dirname(FFMPEG),
  process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe',
);
const FFPROBE = existsSync(siblingProbe) ? siblingProbe : 'ffprobe';
if (!existsSync(FFPROBE) && FFPROBE !== 'ffprobe') throw new Error('ffprobe not found');

const CACHE_ROOT = path.join(REPO_ROOT, 'cache');
const RENDERER_DIR = path.join(REPO_ROOT, 'dist/renderer');
const NAPI_DIR = path.join(REPO_ROOT, 'native/bandori-export-rs/target/release');
const napiFile = path.join(NAPI_DIR, 'bandori-export-napi.node');
if (!existsSync(napiFile)) throw new Error(`Release NAPI addon missing: ${napiFile}`);
const napiStat = await fs.stat(napiFile);
const napiSha256 = createHash('sha256')
  .update(await fs.readFile(napiFile))
  .digest('hex');

const realPipeExporter = createRustExporter({ useRustExporter: true, useRustNapi: true });
const realPipeApi = realPipeExporter.pipeApi();
if (realPipeApi === null) throw new Error('Real NAPI pipeApi() is null — refusing fake A/B');

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bandori-bridge-ab-'));
const outRoot = path.join(root, 'out');
const jobTmpRoot = path.join(root, 'job-tmp');
const pngRoot = path.join(root, 'png');
const pcmRoot = path.join(root, 'pcm');
await fs.mkdir(jobTmpRoot, { recursive: true });
await fs.mkdir(pngRoot, { recursive: true });
await fs.mkdir(pcmRoot, { recursive: true });

const summaryPath = path.join(root, 'ab-summary.json');
const summary = {
  startedAtIso: new Date().toISOString(),
  gitHead: null,
  napi: {
    path: napiFile,
    bytes: napiStat.size,
    mtimeIso: napiStat.mtime.toISOString(),
    sha256: napiSha256,
  },
  ffmpeg: { path: FFMPEG, probe: FFPROBE, source: ffmpegInfo.source ?? null },
  config: {
    width: 1280,
    height: 720,
    crf: 30,
    codec: 'h264',
    encoder: 'cpu (software libx264 via family=software; SwiftShader WebGL)',
    lowPower: false,
    exportJobs: 1,
    useRustExporterForActiveRust: false,
    pipeApi: 'real bandori-export-napi.node via deps.pipeApi',
    ttsProvider: 'none (TtsClient.enabled=false, no real voice synthesis; B disabled-TTS fallback)',
    browserSource: null,
  },
  ttsReality:
    'NO real TTS voice service used: config.tts.provider="none" -> TtsClient.enabled=false. Voice lines follow B built-in disabled-TTS duration/pseudo-lip-sync fallback on BOTH pipelines identically. BGM and SE are real cached MP3 files mixed by real FFmpeg.',
  tenSecondStorySteps: null,
  offlineCachePreflight: null,
  defaultPipelineCheck: null,
  envSwitchCheck: null,
  pairs: [],
  cancels: [],
  failures: [],
};
summary.gitHead = await new Promise((resolve) => {
  execFile('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT }, (err, stdout) =>
    resolve(err ? 'unknown' : String(stdout).trim()),
  );
});

async function saveSummary() {
  const tmp = `${summaryPath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(summary, null, 2), 'utf8');
  await fs.rename(tmp, summaryPath);
}

// ---------------------------------------------------------------------------
// Subprocess helpers (never pipe-mask exit codes)
// ---------------------------------------------------------------------------

function runCapture(cmd, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 240_000;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.env ? { env: options.env } : {}),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`${path.basename(cmd)} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ code, stdout, stderr });
      else
        reject(
          new Error(
            `${path.basename(cmd)} exited ${code}: ${stderr.slice(-600)} ${stdout.slice(-300)}`,
          ),
        );
    });
  });
}

function parseFloatOrNull(s) {
  if (s === undefined || s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

async function measureStreams(file) {
  const { stdout } = await runCapture(FFPROBE, [
    '-v',
    'error',
    '-show_entries',
    'stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,duration,sample_rate,channels,pix_fmt:format=duration,size',
    '-of',
    'json',
    file,
  ]);
  const j = JSON.parse(stdout);
  const v = (j.streams ?? []).find((s) => s.codec_type === 'video');
  const a = (j.streams ?? []).find((s) => s.codec_type === 'audio');
  const { stdout: cfOut } = await runCapture(FFPROBE, [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-count_frames',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'json',
    file,
  ]);
  const cf = JSON.parse(cfOut);
  const nbRead = Number(cf.streams?.[0]?.nb_read_frames ?? 0);
  return {
    video: v
      ? {
          codec: v.codec_name,
          width: v.width,
          height: v.height,
          pixFmt: v.pix_fmt,
          rFrameRate: v.r_frame_rate,
          avgFrameRate: v.avg_frame_rate,
          nbFrames: parseFloatOrNull(v.nb_frames),
          nbReadFrames: nbRead,
          durationSec: parseFloatOrNull(v.duration),
        }
      : null,
    audio: a
      ? {
          codec: a.codec_name,
          sampleRate: a.sample_rate,
          channels: a.channels,
          durationSec: parseFloatOrNull(a.duration),
        }
      : null,
    formatDurationSec: parseFloatOrNull(j.format?.duration),
  };
}

async function measureVolume(file) {
  const { stderr } = await runCapture(FFMPEG, [
    '-hide_banner',
    '-nostats',
    '-i',
    file,
    '-map',
    '0:a:0',
    '-af',
    'volumedetect',
    '-f',
    'null',
    '-',
  ]);
  const meanMatch = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/i.exec(stderr);
  const maxMatch = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/i.exec(stderr);
  const meanRaw = meanMatch ? `${meanMatch[1]} dB` : 'missing';
  const maxRaw = maxMatch ? `${maxMatch[1]} dB` : 'missing';
  const meanDb = meanMatch ? parseFloatOrNull(meanMatch[1]) : null;
  const maxDb = maxMatch ? parseFloatOrNull(maxMatch[1]) : null;
  return { meanDb, maxDb, meanRaw, maxRaw };
}

async function measureBlackdetect(file) {
  const { stderr } = await runCapture(FFMPEG, [
    '-hide_banner',
    '-nostats',
    '-i',
    file,
    '-vf',
    'blackdetect=d=0.1:pix_th=0.10',
    '-an',
    '-f',
    'null',
    '-',
  ]);
  return stderr.split(/\r?\n/).filter((l) => l.includes('black_start:'));
}

async function measurePsnr(bridgeFile, cdpFile, nFrames) {
  const { stderr } = await runCapture(FFMPEG, [
    '-hide_banner',
    '-nostats',
    '-i',
    bridgeFile,
    '-i',
    cdpFile,
    '-lavfi',
    `[0:v]trim=end_frame=${nFrames},setpts=PTS-STARTPTS[a];[1:v]trim=end_frame=${nFrames},setpts=PTS-STARTPTS[b];[a][b]psnr`,
    '-f',
    'null',
    '-',
  ]);
  const lines = stderr.split(/\r?\n/).filter((l) => l.includes('PSNR'));
  const last = lines[lines.length - 1] ?? '';
  const avgM = /average:\s*([\d.]+|inf)/i.exec(last) ?? /psnr_avg["':=\s]+([\d.]+|inf)/i.exec(last);
  const yM = /\by:\s*([\d.]+)/i.exec(last);
  const minM = /\bmin:\s*([\d.]+)/i.exec(last);
  return {
    rawLine: last.trim(),
    averageDb: avgM && avgM[1].toLowerCase() !== 'inf' ? Number(avgM[1]) : avgM ? Infinity : null,
    yDb: yM ? Number(yM[1]) : null,
    minDb: minM ? Number(minM[1]) : null,
  };
}

async function extractPng(file, frameIdx, label) {
  const outPng = path.join(pngRoot, `${label}-f${frameIdx}.png`);
  await runCapture(FFMPEG, [
    '-v',
    'error',
    '-y',
    '-i',
    file,
    '-vf',
    `select=eq(n\\,${frameIdx})`,
    '-frames:v',
    '1',
    '-update',
    '1',
    outPng,
  ]);
  const { stderr } = await runCapture(FFMPEG, [
    '-hide_banner',
    '-nostats',
    '-i',
    outPng,
    '-vf',
    'signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG',
    '-f',
    'null',
    '-',
  ]);
  const m = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(stderr);
  return { path: outPng, frame: frameIdx, yAvg: m ? Number(m[1]) : null };
}

async function decodeMono8k(file, tag) {
  const outRaw = path.join(pcmRoot, `${tag}.f32le`);
  await runCapture(FFMPEG, [
    '-v',
    'error',
    '-y',
    '-i',
    file,
    '-map',
    '0:a:0',
    '-vn',
    '-ac',
    '1',
    '-ar',
    '8000',
    '-f',
    'f32le',
    '-acodec',
    'pcm_f32le',
    outRaw,
  ]);
  const buf = await fs.readFile(outRaw);
  await fs.rm(outRaw, { force: true });
  const len = Math.floor(buf.byteLength / 4);
  return new Float32Array(buf.buffer, buf.byteOffset, len);
}

/** Normalized cross-correlation lag of b relative to a in [startSec, startSec+lenSec]. */
function bestLagCorr(a, b, startSec, lenSec, maxLagMs = 80) {
  const sr = 8000;
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const maxLag = Math.floor((maxLagMs * sr) / 1000);
  const n = Math.min(Math.floor(lenSec * sr), a.length - s0, b.length - s0 - maxLag);
  if (n <= sr * 0.2) return { lagMs: 0, corr: 0 };
  let bestLag = 0;
  let bestCorr = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    const i0 = Math.max(s0, s0 - lag);
    const i1 = Math.min(s0 + n, b.length - lag - 1);
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = i0; i < i1; i += 4) {
      const va = a[i];
      const vb = b[i + lag];
      dot += va * vb;
      e1 += va * va;
      e2 += vb * vb;
    }
    const corr = dot / (Math.sqrt(e1 * e2) + 1e-12);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  return { lagMs: Number(((bestLag / sr) * 1000).toFixed(3)), corr: Number(bestCorr.toFixed(4)) };
}

// ---------------------------------------------------------------------------
// Offline-cached story builders
// ---------------------------------------------------------------------------

const charactersCatalog = JSON.parse(
  await fs.readFile(path.join(CACHE_ROOT, 'catalog/characters.json'), 'utf8'),
);
const bandByChar = new Map(charactersCatalog.map((c) => [Number(c.id), Number(c.bandId)]));
const bgmCatalog = JSON.parse(await fs.readFile(path.join(CACHE_ROOT, 'catalog/bgm.json'), 'utf8'));

const CAST = {
  tomori: { characterId: 36, displayName: '高松灯', bundle: '036_casual-2023', bandId: 45 },
  tomoriSummer: {
    characterId: 36,
    displayName: '高松灯',
    bundle: '036_school_summer-2023',
    bandId: 45,
  },
  anon: { characterId: 37, displayName: '千早爱音', bundle: '037_casual-2023', bandId: 45 },
  kasumi: { characterId: 1, displayName: '户山香澄', bundle: '001_school_summer', bandId: 1 },
  tae: { characterId: 2, displayName: '花园多惠', bundle: '002_school_summer', bandId: 1 },
  arisa: { characterId: 5, displayName: '市谷有咲', bundle: '005_school_winter-2023', bandId: 1 },
};

const manifestCache = new Map();
function getManifest(bundleKey) {
  if (manifestCache.has(bundleKey)) return manifestCache.get(bundleKey);
  const mp = path.join(CACHE_ROOT, 'assets/live2d/chara', bundleKey, '.complete.json');
  const m = JSON.parse(readFileSync(mp, 'utf8')).manifest;
  manifestCache.set(bundleKey, m);
  return m;
}

function pickMotion(bundle, candidates) {
  const set = new Set(getManifest(bundle).motions);
  return candidates.find((c) => set.has(c)) ?? '';
}
function pickExpr(bundle, candidates) {
  const set = new Set(getManifest(bundle).expressions);
  return candidates.find((c) => set.has(c)) ?? 'default';
}

// All cached offline; YAVG measured via ffmpeg signalstats so NO background is the solid-black asset.
const BGS = {
  roomA: 'bg00030', // scenario3 cafe sunset, YAVG ~132
  roomB: 'bg00039', // scenario3 room variant, YAVG ~136
  hallA: 'bg00739', // scenario73 background, YAVG ~127 (replaces solid-black asset bg00064 YAVG=16)
  hallB: 'bg00065', // scenario6 bright variant, YAVG ~152
  stage: 'bg00455', // scenario45 stage, YAVG ~149
  bright: 'bg01000', // scenario100 background, YAVG ~131
};
const BGMS = {
  normal: '03_normal',
  rain: '41_rain_drizzle',
  comical: '49_comical',
  tender: '13_shittori',
};
const SES = {
  tap: { seBundleName: 'event306', se: 'SE_TAP_ON_THE_DESK' },
  rain: { seBundleName: 'event119', se: 'SE_RAIN_NORMAL_ROOM' },
  guitar: { seBundleName: 'animeremake', se: 'SE_GUITAR_NOT_AMP' },
  door: { seBundleName: 'event257', se: 'SE_DOOR_HOME_OPEN' },
  memory: { seBundleName: 'event178', se: 'SE_REMINISCENCE' },
};

function bgFilePath(bgId) {
  const scenario = Math.floor(Number(bgId.slice(2)) / 10);
  return path.join(CACHE_ROOT, `assets/bg/scenario${scenario}/${bgId}.png`);
}
function bgmFileForKey(bgmId) {
  const entry = bgmCatalog.find((e) => String(e.id).toLowerCase() === bgmId.toLowerCase());
  const fileName = entry?.fileName ?? `${bgmId}.mp3`;
  return path.join(CACHE_ROOT, `assets/sound/scenario_bgm/${bgmId}/${fileName}`);
}

function buildStoryFromSpec(spec, allowLintFailure = false) {
  const lines = [];
  let seq = 0;
  const id = (p) => `${spec.slug}-${p}-${++seq}`;
  const castUsed = new Map();
  const bgIds = new Set([spec.bg ?? BGS.roomA]);
  const bgmIds = new Set([spec.bgm ?? BGMS.normal]);
  const seKeys = new Set();
  const bandIds = new Set();

  // Pre-scan members so MyGO (band 45/46) gap rule matches story.meta.bandIds after build.
  const preBands = new Set();
  for (const op of spec.ops) {
    if (Array.isArray(op.placements)) for (const [m] of op.placements) preBands.add(m.bandId);
    if (op.who) preBands.add(op.who.bandId);
  }
  const hasBand45Or46 = preBands.has(45) || preBands.has(46);
  // Mirror linter `NO_ZERO_GAP_ACTION` pendingAction state machine:
  // pending cleared only on say (needs >= requiredSec) or wait (durationSec >= requiredSec).
  const layoutMoveRequiredSec = Math.max(0.5, hasBand45Or46 ? 1.2 : 0);
  let pendingGapSec = 0;

  const addAppear = (member, slot) => {
    castUsed.set(member.characterId, member);
    bandIds.add(member.bandId);
    lines.push({
      kind: 'layout',
      id: id('ap'),
      layoutType: 2,
      characterId: member.characterId,
      costumeType: member.bundle,
      sideFrom: slot,
      sideTo: slot,
      delaySec: 0,
      blocking: false,
    });
  };

  const addSay = (member, body, opts = {}) => {
    castUsed.set(member.characterId, member);
    bandIds.add(member.bandId);
    if (pendingGapSec > 0) {
      lines.push({ kind: 'wait', id: id('gapw'), durationSec: pendingGapSec });
      pendingGapSec = 0;
    }
    const motions = [];
    if (opts.motion !== false) {
      motions.push({
        characterId: member.characterId,
        motionName: pickMotion(member.bundle, opts.motions ?? ['nod01', 'idle01', 'idle02']),
        expressionName: pickExpr(member.bundle, opts.exprs ?? ['smile01', 'default']),
        timingSyncValue: 0,
      });
    }
    const beat = {
      kind: 'say',
      id: id('say'),
      speakerId: member.characterId,
      displayName: member.displayName,
      body,
      lipSyncMode: opts.lipSyncMode ?? 1,
      motions,
      closeWindow: false,
      hideWindowOnStart: false,
    };
    if (opts.waitAfterSec !== undefined) beat.waitAfterSec = opts.waitAfterSec;
    lines.push(beat);
  };

  const addBgm = (bgmId, volume = 0.85) => {
    bgmIds.add(bgmId);
    lines.push({
      kind: 'sound',
      id: id('bgm'),
      channel: 'bgm',
      bgm: bgmId,
      volume,
      durationSec: 0,
      blocking: false,
    });
  };

  const addSe = (se, volume = 0.9) => {
    seKeys.add(`${se.seBundleName}:${se.se}`);
    lines.push({
      kind: 'sound',
      id: id('se'),
      channel: 'se',
      seBundleName: se.seBundleName,
      se: se.se,
      volume,
      durationSec: 0.1,
      blocking: false,
    });
  };

  const addWait = (sec) => {
    const dur = pendingGapSec > 0 ? Math.max(sec, pendingGapSec) : sec;
    pendingGapSec = 0;
    lines.push({ kind: 'wait', id: id('w'), durationSec: dur });
  };

  const addCam = (command, durationSec, extra = {}) =>
    lines.push({ kind: 'camera', id: id('cam'), command, durationSec, noWait: false, ...extra });

  const addBg = (bgId) => {
    bgIds.add(bgId);
    const durationSec = 0.7;
    const requiredSec = Math.round(Math.max(durationSec, hasBand45Or46 ? 1.2 : 0.5) * 1000) / 1000;
    pendingGapSec = Math.max(pendingGapSec, requiredSec);
    lines.push({
      kind: 'effect',
      id: id('bg'),
      effectType: 7,
      stringVal: bgId,
      stringValSub: bgId,
      durationSec,
      blocking: false,
    });
  };

  const addTelop = (text, sec = 1.5) =>
    lines.push({
      kind: 'telop',
      id: id('tel'),
      text,
      position: 'top-left',
      durationSec: sec,
    });

  const addIcon = (member, icon, sec = 1.2) => {
    castUsed.set(member.characterId, member);
    lines.push({
      kind: 'emotionIcon',
      id: id('ico'),
      characterId: member.characterId,
      icon,
      durationSec: sec,
    });
  };

  for (const op of spec.ops) {
    if (op.t === 'setup') {
      op.placements.forEach(([member, slot]) => addAppear(member, slot));
      if (op.telop) addTelop(op.telop, 1.2);
    } else if (op.t === 'say') addSay(op.who, op.text, op);
    else if (op.t === 'wait') addWait(op.sec);
    else if (op.t === 'bgm') addBgm(op.bgm, op.volume ?? 0.85);
    else if (op.t === 'se') addSe(op.se, op.volume ?? 0.9);
    else if (op.t === 'cam') addCam(op.command, op.sec, op.extra ?? {});
    else if (op.t === 'bg') addBg(op.bg);
    else if (op.t === 'icon') addIcon(op.who, op.icon, op.sec ?? 1.2);
    else if (op.t === 'telop') addTelop(op.text, op.sec ?? 1.5);
    else if (op.t === 'move') {
      castUsed.set(op.who.characterId, op.who);
      pendingGapSec = Math.max(pendingGapSec, layoutMoveRequiredSec);
      lines.push({
        kind: 'layout',
        id: id('mv'),
        layoutType: 1,
        characterId: op.who.characterId,
        sideFrom: op.from,
        sideTo: op.to,
        moveSpeedType: op.speed ?? 1,
        blocking: true,
        delaySec: 0.3,
      });
    } else {
      throw new Error(`Unknown story op: ${JSON.stringify(op)}`);
    }
  }

  const bg = spec.bg ?? BGS.roomA;
  const bgm = spec.bgm ?? BGMS.normal;
  const story = parseStoryScript({
    format: 'bandori.story-script/1',
    id: spec.slug,
    title: spec.title ?? spec.slug,
    language: 'cn',
    meta: {
      bandIds: [...bandIds].sort((a, b) => a - b),
      era: 'modern_s3',
      source: 'ai',
      allowEnsembleWide: true,
    },
    appearCharacters: [...castUsed.values()].map((m) => ({
      characterId: m.characterId,
      costumeType: m.bundle,
      displayName: m.displayName,
      bandId: m.bandId ?? bandByChar.get(m.characterId),
    })),
    initial: {
      bgId: bg,
      bgBundle: `bg/scenario${Math.floor(Number(bg.slice(2)) / 10)}`,
      bgm,
      bgmVolume: 0.85,
    },
    beats: lines,
  });

  const lint = lintStoryScript(story);
  const lintErrorDetails = lint.diagnostics.filter((d) => d.severity === 'ERROR');
  if (!allowLintFailure && (!lint.ok || lint.errorCount > 0)) {
    throw new Error(
      `Story ${spec.slug} failed lint (${lint.errorCount} errors, ${lint.warnCount} warnings): ${JSON.stringify(lint.diagnostics)}`,
    );
  }

  // Offline preflight: assert every referenced asset file exists locally.
  const missing = [];
  for (const b of bgIds) if (!existsSync(bgFilePath(b))) missing.push(`bg:${b}`);
  for (const b of bgmIds) if (!existsSync(bgmFileForKey(b))) missing.push(`bgm:${b}`);
  for (const sk of seKeys) {
    const [bundle, name] = sk.split(':');
    const p = path.join(CACHE_ROOT, 'assets/sound/se', bundle, `${name}.mp3`);
    if (!existsSync(p)) missing.push(`se:${sk}`);
  }
  for (const m of castUsed.values()) {
    const mp = path.join(CACHE_ROOT, 'assets/live2d/chara', m.bundle, '.complete.json');
    if (!existsSync(mp)) missing.push(`live2d:${m.bundle}`);
  }
  if (missing.length > 0)
    throw new Error(`Offline cache preflight missing files: ${missing.join(', ')}`);

  const estStoryFrames = estimateStoryFramesLocal(story);
  return {
    story,
    expectedStoryFrames: estStoryFrames,
    expectedDurationSec: Number(((estStoryFrames * 1000) / 60 / 1000).toFixed(4)),
    lint: {
      ok: lint.ok,
      errorCount: lint.errorCount,
      warnCount: lint.warnCount,
      warningsSample: lint.diagnostics
        .filter((d) => d.severity === 'WARN')
        .slice(0, 6)
        .map((d) => `${d.ruleId}: ${d.message}`),
    },
    lintErrorDetails,
    preflight: {
      bgCount: bgIds.size,
      bgmCount: bgmIds.size,
      seCount: seKeys.size,
      live2dCount: castUsed.size,
      allLocalFilesPresent: true,
    },
    castSize: castUsed.size,
  };
}

function estimateBeatFramesLocal(beat) {
  switch (beat.kind) {
    case 'say':
      return sayDurationFrames(beat);
    case 'layout':
      if (!beat.blocking && (beat.delaySec ?? 0) === 0) return 0;
      // Matches player.ts estimateBeatFrames layout branch (`LAYOUT_SETTLE_SEC = 0.28`).
      return framesForSeconds(0.28 + (beat.delaySec ?? 0));
    case 'wait':
      return framesForSeconds(beat.durationSec);
    case 'effect':
      return framesForSeconds(beat.durationSec);
    case 'sound':
      return framesForSeconds(beat.durationSec);
    case 'emotionIcon':
    case 'telop':
      return framesForSeconds(beat.durationSec);
    case 'camera':
      return framesForSeconds(beat.durationSec ?? 0.5);
    default:
      throw new Error(`Unhandled beat kind in local estimate: ${beat.kind}`);
  }
}

function estimateStoryFramesLocal(story) {
  let total = 0;
  for (const b of story.beats) total += estimateBeatFramesLocal(b);
  return Math.max(1, total);
}

// 10s = 600 story steps sanity across non-divisor and divisor fps.
const tenSecChecks = [24, 25, 30, 60].map((fps) => {
  const n = fps * 10;
  let sum = 0;
  for (let vf = 0; vf < n; vf += 1) sum += storyStepsForVideoFrame(vf, fps);
  return {
    fps,
    videoFrames: n,
    sumStorySteps: sum,
    storyFrameAtEnd: storyFrameForVideoFrame(n, fps),
    storyMillisAt600: storyMillis(600),
    ok: sum === 600 && storyFrameForVideoFrame(n, fps) === 600 && storyMillis(600) === 10_000,
  };
});
summary.tenSecondStorySteps = tenSecChecks;
if (!tenSecChecks.every((c) => c.ok))
  throw new Error(`10s=600 story steps check failed: ${JSON.stringify(tenSecChecks)}`);

// ---------------------------------------------------------------------------
// Story case matrix (12 pairs)
// ---------------------------------------------------------------------------

const { tomori, tomoriSummer, anon, kasumi, tae, arisa } = CAST;

const CASES = [
  {
    id: 'pair01',
    label: '24fps solo short ~5s pure dialogue + 1 BGM + 1 SE',
    fps: 24,
    spec: {
      slug: 'ab01solo',
      bg: BGS.roomA,
      bgm: BGMS.normal,
      ops: [
        { t: 'setup', placements: [[tomori, 4]] },
        { t: 'say', who: tomori, text: '今天排练室窗外的光线很安静。' },
        { t: 'say', who: tomori, text: '再把第一句歌词，慢慢唱一遍吧。' },
        { t: 'se', se: SES.tap },
        { t: 'wait', sec: 0.8 },
        { t: 'say', who: tomori, text: '把节拍器再调慢一点，跟呼吸对齐。' },
        { t: 'wait', sec: 0.9 },
      ],
    },
  },
  {
    id: 'pair02',
    label: '25fps solo ~10-12s BGM switch + motions + SE',
    fps: 25,
    spec: {
      slug: 'ab02solo',
      bg: BGS.hallA,
      bgm: BGMS.normal,
      ops: [
        { t: 'setup', placements: [[kasumi, 4]] },
        {
          t: 'say',
          who: kasumi,
          text: '听，前奏一响起来，心跳就跟着快了两拍！',
          motions: ['jaan01', 'nod01'],
          exprs: ['smile01', 'default'],
        },
        { t: 'bgm', bgm: BGMS.comical },
        {
          t: 'say',
          who: kasumi,
          text: '欸？大家怎么突然都换了一种眼神看我？',
          motions: ['surprised01', 'eeto01'],
          exprs: ['surprised01', 'default'],
        },
        { t: 'se', se: SES.guitar },
        {
          t: 'say',
          who: kasumi,
          text: '不管啦，先弹完这一小节再说！',
          motions: ['gattsu01', 'nod02'],
          exprs: ['kime01', 'smile01'],
        },
        { t: 'wait', sec: 0.8 },
        {
          t: 'say',
          who: kasumi,
          text: '手指已经热起来了，接下来把副歌也连起来！',
          motions: ['nod01'],
          exprs: ['smile01'],
        },
        { t: 'se', se: SES.tap, volume: 0.7 },
        {
          t: 'say',
          who: kasumi,
          text: '这一次绝对不抢拍，跟着心跳稳稳地走下去。',
          motions: ['gattsu01'],
          exprs: ['kime01', 'smile02'],
        },
        { t: 'wait', sec: 1.2 },
      ],
    },
  },
  {
    id: 'pair03',
    label: '30fps solo long static wait windows (repeat-heavy)',
    fps: 30,
    spec: {
      slug: 'ab03stat',
      bg: BGS.roomB,
      bgm: BGMS.tender,
      ops: [
        { t: 'setup', placements: [[tomoriSummer, 4]] },
        { t: 'say', who: tomoriSummer, text: '……', motion: false },
        { t: 'wait', sec: 3.0 },
        {
          t: 'say',
          who: tomoriSummer,
          text: '有些话，想等风停下来的时候再说。',
          motion: false,
          lipSyncMode: 0,
        },
        { t: 'wait', sec: 2.8 },
        { t: 'say', who: tomoriSummer, text: '现在，稍微有一点点敢开口了。', motion: false },
        { t: 'wait', sec: 2.0 },
      ],
    },
  },
  {
    id: 'pair04',
    label: '24fps duo 2 BGM switches + rain/tap SE',
    fps: 24,
    spec: {
      slug: 'ab04duo',
      bg: BGS.hallB,
      bgm: BGMS.normal,
      ops: [
        {
          t: 'setup',
          placements: [
            [tomori, 3],
            [anon, 7],
          ],
        },
        {
          t: 'say',
          who: anon,
          text: 'tomori，你看窗外开始下雨了！',
          motions: ['surprised01'],
          exprs: ['surprised01', 'smile01'],
        },
        { t: 'se', se: SES.rain, volume: 0.7 },
        { t: 'bgm', bgm: BGMS.rain },
        { t: 'say', who: tomori, text: '嗯，雨声落在玻璃上的节奏，很像鼓点。' },
        { t: 'bgm', bgm: BGMS.comical },
        {
          t: 'say',
          who: anon,
          text: '那这个节奏，要不要配一把突然的吉他？',
          motions: ['kime01', 'angry01'],
          exprs: ['kime01', 'smile02'],
        },
        { t: 'se', se: SES.tap },
        { t: 'wait', sec: 0.7 },
        { t: 'say', who: tomori, text: '那就再来一次，这次我从间奏开始数拍子。' },
        { t: 'say', who: anon, text: '好耶！弹错的人要请大家喝奶茶哦！', exprs: ['smile02'] },
        { t: 'wait', sec: 1.0 },
      ],
    },
  },
  {
    id: 'pair05',
    label: '25fps duo strong motion/camera/slide choreography',
    fps: 25,
    spec: {
      slug: 'ab05cam',
      bg: BGS.stage,
      bgm: BGMS.comical,
      ops: [
        {
          t: 'setup',
          placements: [
            [kasumi, 3],
            [tae, 7],
          ],
        },
        {
          t: 'cam',
          command: 'Zoom',
          sec: 0.6,
          extra: { zoomMul: 1.22, targetCharacterId: 1, distance: 2 },
        },
        {
          t: 'say',
          who: kasumi,
          text: '灯光准备，三、二、一！',
          motions: ['kime01', 'gattsu01'],
          exprs: ['kime01', 'smile02'],
        },
        { t: 'cam', command: 'Shake', sec: 0.5, extra: { shakeStrength: 0.35 } },
        { t: 'move', who: tae, from: 7, to: 5, speed: 1 },
        { t: 'wait', sec: 0.6 },
        {
          t: 'say',
          who: tae,
          text: '贝斯已经到位，从这里接副歌。',
          motions: ['kime01', 'nod01'],
          exprs: ['smile01', 'tae_smile01'],
        },
        { t: 'cam', command: 'PanV2', sec: 0.7, extra: { panX: 0.12 } },
        {
          t: 'say',
          who: kasumi,
          text: '好，全场一起唱到最响！',
          motions: ['jaan01'],
          exprs: ['smile02'],
        },
        { t: 'cam', command: 'Dolly', sec: 0.6, extra: { dollyStrength: 0.4, zoomMul: 1.1 } },
        { t: 'wait', sec: 0.6 },
      ],
    },
  },
  {
    id: 'pair06',
    label: '30fps duo background switch (effectType 7) + BGM switch',
    fps: 30,
    spec: {
      slug: 'ab06bg',
      bg: BGS.roomA,
      bgm: BGMS.rain,
      ops: [
        {
          t: 'setup',
          placements: [
            [tomori, 3],
            [anon, 7],
          ],
        },
        { t: 'say', who: tomori, text: '这一页分镜，先放在练习室里。' },
        { t: 'bg', bg: BGS.roomB },
        { t: 'bgm', bgm: BGMS.tender },
        { t: 'say', who: anon, text: '切到另一边之后，背景颜色也变暖了。', exprs: ['smile01'] },
        { t: 'bg', bg: BGS.hallA },
        { t: 'bgm', bgm: BGMS.normal },
        { t: 'say', who: tomori, text: '再换一次，看看走廊的镜头感。' },
        { t: 'wait', sec: 0.5 },
      ],
    },
  },
  {
    id: 'pair07',
    label: '25fps trio (char 1,2,5) ensemble dialogue + icon/telop',
    fps: 25,
    spec: {
      slug: 'ab07trio',
      bg: BGS.bright,
      bgm: BGMS.normal,
      ops: [
        {
          t: 'setup',
          placements: [
            [kasumi, 1],
            [tae, 4],
            [arisa, 7],
          ],
          telop: '放学后·排练室',
        },
        { t: 'say', who: kasumi, text: '香澄先来起个头，今天也要闪闪发光！', exprs: ['smile01'] },
        { t: 'icon', who: arisa, icon: 'sweat', sec: 1.1 },
        {
          t: 'say',
          who: arisa,
          text: '别自顾自往前冲啊，节拍器都快跟不上了。',
          motions: ['angry01'],
          exprs: ['angry01'],
        },
        { t: 'bgm', bgm: BGMS.comical },
        {
          t: 'say',
          who: tae,
          text: '我觉得……刚才那样挺可爱的。',
          exprs: ['tae_smile01', 'smile01'],
        },
        { t: 'icon', who: kasumi, icon: 'music', sec: 1.3 },
        { t: 'wait', sec: 0.5 },
      ],
    },
  },
  {
    id: 'pair08',
    label: '24fps 5-cast wide ensemble + camera + 2 BGM switches + SE',
    fps: 24,
    spec: {
      slug: 'ab08five',
      bg: BGS.stage,
      bgm: BGMS.normal,
      ops: [
        {
          t: 'setup',
          placements: [
            [kasumi, 1],
            [tae, 3],
            [tomori, 4],
            [anon, 7],
            [arisa, 5],
          ],
        },
        {
          t: 'say',
          who: kasumi,
          text: '五个人一起站在台上的感觉，真的很不一样！',
          exprs: ['smile01'],
        },
        { t: 'cam', command: 'Zoom', sec: 0.6, extra: { zoomMul: 1.18, distance: 2 } },
        {
          t: 'say',
          who: arisa,
          text: '先把队形站稳，别挤到旁边的人。',
          exprs: ['arisa_serious', 'angry01'],
        },
        { t: 'bgm', bgm: BGMS.rain },
        { t: 'se', se: SES.door },
        {
          t: 'say',
          who: tomori,
          text: '灯光暗下来的这一刻，能听见彼此的呼吸。',
          exprs: ['default'],
        },
        {
          t: 'say',
          who: anon,
          text: '那就把这首歌唱到最后吧！',
          motions: ['nod01', 'kime01'],
          exprs: ['smile02'],
        },
        { t: 'bgm', bgm: BGMS.tender },
        { t: 'cam', command: 'Dolly', sec: 0.7, extra: { dollyStrength: 0.5 } },
        { t: 'say', who: tae, text: '嗯，一起唱到最后。', exprs: ['tae_smile01', 'smile01'] },
        { t: 'se', se: SES.memory, volume: 0.7 },
        { t: 'wait', sec: 0.8 },
      ],
    },
  },
  {
    id: 'pair09',
    label: '30fps longer ~20s+ 4 BGM switches + SEs',
    fps: 30,
    spec: {
      slug: 'ab09long',
      bg: BGS.hallA,
      bgm: BGMS.normal,
      ops: [
        {
          t: 'setup',
          placements: [
            [tomori, 3],
            [anon, 7],
          ],
        },
        { t: 'say', who: anon, text: '第一幕开场，先用最平稳的日常曲子。' },
        { t: 'wait', sec: 1.2 },
        { t: 'bgm', bgm: BGMS.rain },
        { t: 'say', who: tomori, text: '天色暗下来了，雨声盖过了走廊的脚步。' },
        { t: 'se', se: SES.rain, volume: 0.65 },
        { t: 'wait', sec: 1.4 },
        { t: 'bgm', bgm: BGMS.comical },
        {
          t: 'say',
          who: anon,
          text: '结果下一秒突然变成这种轻快的旋律，反差也太大了吧！',
          exprs: ['smile02'],
        },
        { t: 'cam', command: 'Focus', sec: 0.5, extra: { targetCharacterId: 37, distance: 3 } },
        { t: 'se', se: SES.guitar },
        { t: 'wait', sec: 1.2 },
        { t: 'bgm', bgm: BGMS.tender },
        { t: 'say', who: tomori, text: '可到了最后，还是想回到那首温柔的歌。', exprs: ['smile01'] },
        { t: 'bg', bg: BGS.roomA },
        { t: 'say', who: anon, text: '那就说定了，下一次也从这里开始。', exprs: ['smile01'] },
        { t: 'se', se: SES.tap },
        { t: 'wait', sec: 1.5 },
        {
          t: 'say',
          who: tomori,
          text: '走廊尽头的灯还亮着，像刚才没有落完的最后一个音符。',
          motion: false,
        },
        { t: 'wait', sec: 2.4 },
        {
          t: 'say',
          who: anon,
          text: '那就把它收进今天的排练记录里，明天再接着往下写！',
          exprs: ['smile02'],
        },
        { t: 'cam', command: 'Zoom', sec: 0.6, extra: { zoomMul: 1.12 } },
        { t: 'wait', sec: 2.2 },
      ],
    },
  },
  {
    id: 'pair10',
    label: '24fps ~20s alternating static waits and active bursts',
    fps: 24,
    spec: {
      slug: 'ab10statmix',
      bg: BGS.hallB,
      bgm: BGMS.normal,
      ops: [
        {
          t: 'setup',
          placements: [
            [kasumi, 3],
            [tae, 7],
          ],
        },
        { t: 'wait', sec: 2.6 },
        {
          t: 'say',
          who: kasumi,
          text: '第一段短句，打破安静！',
          motions: ['jaan01'],
          exprs: ['smile01'],
        },
        { t: 'wait', sec: 3.0 },
        {
          t: 'say',
          who: tae,
          text: '第二段回应，中间留足静止画面。',
          motions: ['sad01'],
          exprs: ['sad01'],
        },
        { t: 'wait', sec: 2.6 },
        {
          t: 'say',
          who: kasumi,
          text: '安静和热闹交替，才像一首歌。',
          motions: ['nod01'],
          exprs: ['smile02'],
        },
        { t: 'wait', sec: 2.2 },
        {
          t: 'say',
          who: tae,
          text: '再停一会儿也没关系，旋律会在安静里自己往前走。',
          motion: false,
          exprs: ['tae_smile01', 'smile01'],
        },
        { t: 'wait', sec: 3.0 },
        { t: 'say', who: kasumi, text: '嗯，那就这样慢慢地收尾吧。', motion: false },
        { t: 'wait', sec: 2.4 },
      ],
    },
  },
  {
    id: 'pair11',
    label: '25fps lipSyncMode 0/1/2 mix + telop/icon (cdp side uses CODE DEFAULT, env unset)',
    fps: 25,
    spec: {
      slug: 'ab11lip',
      bg: BGS.roomB,
      bgm: BGMS.tender,
      ops: [
        {
          t: 'setup',
          placements: [
            [tomori, 3],
            [arisa, 7],
          ],
        },
        { t: 'telop', text: '旁白：傍晚六点的社团教室', sec: 1.6 },
        {
          t: 'say',
          who: tomori,
          text: '（内心独白模式，嘴唇保持闭合。）',
          lipSyncMode: 2,
          motion: false,
        },
        { t: 'say', who: tomori, text: '这句是普通开口对白，正常唇形模式。', lipSyncMode: 1 },
        {
          t: 'say',
          who: arisa,
          text: '这句作为旁白处理，不驱动嘴型。',
          lipSyncMode: 0,
          motion: false,
        },
        { t: 'icon', who: arisa, icon: 'idea', sec: 1.2 },
        { t: 'say', who: tomori, text: '三种唇形模式在同一段里切换。', lipSyncMode: 1 },
        { t: 'wait', sec: 0.4 },
      ],
    },
  },
  {
    id: 'pair12',
    label: '30fps BANDORI_RENDER_PIPELINE env switch exercised sequentially',
    fps: 30,
    useEnvSwitch: true,
    spec: {
      slug: 'ab12env',
      bg: BGS.bright,
      bgm: BGMS.normal,
      ops: [
        {
          t: 'setup',
          placements: [
            [anon, 4],
            [tomori, 7],
          ],
        },
        { t: 'bgm', bgm: BGMS.comical },
        {
          t: 'say',
          who: anon,
          text: '用环境变量灰度开关跑一遍桥接，切歌点也要准！',
          motions: ['kime01'],
          exprs: ['kime01', 'smile01'],
        },
        { t: 'se', se: SES.guitar },
        { t: 'bgm', bgm: BGMS.normal },
        { t: 'say', who: tomori, text: '切回日常曲，看看毫秒差是不是零。' },
        { t: 'cam', command: 'Zoom', sec: 0.5, extra: { zoomMul: 1.15 } },
        { t: 'say', who: anon, text: '桥接和截图两条路，画面也要一模一样！', exprs: ['smile01'] },
        { t: 'wait', sec: 1.2 },
      ],
    },
  },
];

// ---------------------------------------------------------------------------
// Adapter factory (real Chromium + real NAPI pipeApi, all temp outputs in root)
// ---------------------------------------------------------------------------

const browsers = new Set();
const launchLog = [];
const adapters = [];
let activeLaunchTracker = null;

async function launchTracked(opts) {
  const b = await DirectChromiumBrowser.launch(opts);
  browsers.add(b);
  launchLog.push({ pid: b.pid, port: b.port, atIso: new Date().toISOString() });
  if (activeLaunchTracker !== null) activeLaunchTracker(b);
  return b;
}

function makeAdapter(modeOrOptions, outputDir, mkdtempRoot = jobTmpRoot) {
  const config = BandoriConfigSchema.parse({
    video: {
      width: 1280,
      height: 720,
      fps: 30, // per-request video.fps patch overrides per job
      encoder: 'cpu',
      lowPower: false,
      codec: 'h264',
      crf: 30,
    },
    export: {
      useRustExporter: false,
      useRustNapi: true,
      exportJobs: 1,
      outputDir,
      fileRetentionHours: 24,
    },
    assets: { minIntervalMs: 0, maxRetries: 0 },
    tts: { provider: 'none' },
    render: { chromePath: '', browserRecycleExports: 30, workerRecycleExports: 5 },
  });
  const deps = {
    launchBrowser: launchTracked,
    rustExporter: null, // activeRust null -> sequential cdp-jpeg (never parallel) and real ffmpeg mixExportAudio
    pipeApi: realPipeApi, // real native NAPI pipe methods
    mkdtemp: async (prefix) => {
      await fs.mkdir(mkdtempRoot, { recursive: true });
      return fs.mkdtemp(path.join(mkdtempRoot, `${path.basename(prefix)}-`));
    },
  };
  if (modeOrOptions && modeOrOptions.mode !== undefined) deps.pipelineMode = modeOrOptions.mode;

  return createExportBridgeAdapter(
    {
      config,
      cacheRoot: CACHE_ROOT,
      outputDir,
      rendererDir: RENDERER_DIR,
      bridgeToken: 'ab-local-token',
      logger: {
        info() {},
        warn: (...a) =>
          console.log(
            '[adapter-warn]',
            ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))),
          ),
        error: (...a) => console.log('[adapter-err]', ...a.map((x) => String(x))),
        debug() {},
      },
      // Omit assetCache and tts so adapter builds real default AssetCache (repo cacheRoot) and real TtsClient(provider='none').
      oneshotRegistry: null,
    },
    deps,
  );
}

// ---------------------------------------------------------------------------
// Per-output measurement & comparison
// ---------------------------------------------------------------------------

async function measureOutput(file, fps) {
  const st = await measureStreams(file);
  const vol = await measureVolume(file);
  const bd = await measureBlackdetect(file);
  const v = st.video;
  if (!v || !st.audio)
    throw new Error(`Missing video/audio stream in ${file}: ${JSON.stringify(st)}`);
  const expectedRate = `${fps}/1`;
  const vDur = v.durationSec ?? v.nbReadFrames / fps;
  const aDur = st.audio.durationSec ?? 0;
  const avDiff = Math.abs(vDur - aDur);
  return {
    video: v,
    audio: st.audio,
    formatDurationSec: st.formatDurationSec,
    videoFramesDurationSec: Number(((v.nbReadFrames || v.nbFrames) / fps).toFixed(4)),
    avDurationDiffSec: Number(avDiff.toFixed(4)),
    avDiffLimitSec: Number(Math.max(1 / fps, 0.05).toFixed(4)),
    rateExact: v.rFrameRate === expectedRate,
    avgRateExact: v.avgFrameRate === expectedRate || v.avgFrameRate === `${fps}/1`,
    volume: vol,
    nonSilent: vol.maxDb !== null && vol.maxDb > -60,
    blackdetect: bd,
  };
}

async function runOneJob(adapter, story, fps, jobId, outputDir, hooks = {}) {
  const signal = hooks.signal;
  const finalMp4 = path.join(outputDir, `${jobId.replace(/[^A-Za-z0-9._-]+/g, '_')}.mp4`);
  const t0 = Date.now();
  let resolvedValue = null;
  let rejectedError = null;
  const phases = [];
  const progressEvents = [];
  const execPromise = adapter
    .execute(
      { story, ...(fps !== undefined ? { video: { fps } } : {}) },
      {
        jobId,
        signal: signal ?? new AbortController().signal,
        report: (ev) => {
          if (ev?.type === 'phase') phases.push({ phase: ev.phase, wallMs: Date.now() - t0 });
          if (ev?.type === 'progress')
            progressEvents.push({
              frame: ev.frame,
              totalFrames: ev.totalFrames,
              progress: ev.progress,
              wallMs: Date.now() - t0,
            });
          hooks.onReport?.(ev, Date.now() - t0);
        },
      },
    )
    .then(
      (v) => {
        resolvedValue = v;
      },
      (e) => {
        rejectedError = e;
      },
    );

  await execPromise;
  const wallMs = Date.now() - t0;

  const tmpCheckDir = hooks.jobTmpCheckDir ?? jobTmpRoot;
  const jobTmpLeftovers = await fs.readdir(tmpCheckDir).catch(() => []);
  let diag = null;
  if (resolvedValue !== null) {
    const stem = jobId.replace(/[^A-Za-z0-9._-]+/g, '_');
    const candidates = [
      path.join(outputDir, `${stem}.diagnostics.json`),
      path.join(outputDir, path.basename(String(resolvedValue.diagnosticsUrl ?? ''))),
    ];
    for (const p of candidates) {
      if (p.endsWith('.json') && existsSync(p)) {
        diag = JSON.parse(await fs.readFile(p, 'utf8'));
        break;
      }
    }
    if (diag === null) {
      const files = await fs.readdir(outputDir).catch(() => []);
      const jsonName = files.find((f) => f.endsWith('.json') && f.includes(jobId));
      if (jsonName) diag = JSON.parse(await fs.readFile(path.join(outputDir, jsonName), 'utf8'));
    }
  }

  return {
    wallMs,
    resolved: resolvedValue !== null,
    value: resolvedValue,
    error: rejectedError ? String(rejectedError?.message ?? rejectedError) : null,
    errorName: rejectedError?.name ?? null,
    finalMp4,
    finalExists: existsSync(finalMp4),
    jobTmpLeftovers,
    diag,
    phases,
    progressEvents,
    pipeline: diag?.pipeline ?? null,
    bridgePipe: diag?.bridgePipe ?? null,
    totalFrames: resolvedValue?.totalFrames ?? diag?.frameCount ?? null,
  };
}

// Process polling for own ffmpeg PIDs (matches ONLY command lines containing this script's unique root path).
const rootWinLower = root.toLowerCase().replace(/\//g, '\\');
function queryOwnFfmpegPids() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process -Filter "Name=\'ffmpeg.exe\'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress',
      ],
      { timeout: 8_000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        try {
          const parsed = JSON.parse(stdout);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          const mine = arr
            .filter(
              (p) =>
                p &&
                typeof p.CommandLine === 'string' &&
                p.CommandLine.toLowerCase().includes(rootWinLower),
            )
            .map((p) => Number(p.ProcessId))
            .filter((n) => Number.isInteger(n) && n > 0);
          resolve(mine);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

async function findOwnFfmpegByCommandLine() {
  return await queryOwnFfmpegPids();
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e?.code === 'ESRCH') return false;
    return true; // EPERM means alive (not expected for own user processes)
  }
}

async function startFfmpegPoller() {
  const seen = new Set();
  let stopped = false;
  let inFlight = false;
  const tick = async (force = false) => {
    if ((!force && stopped) || inFlight) return;
    inFlight = true;
    try {
      const pids = await queryOwnFfmpegPids();
      for (const p of pids) seen.add(p);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void tick(false), 300);
  timer.unref?.();
  await tick(true);
  return {
    seen,
    async stopAndVerify() {
      stopped = true;
      clearInterval(timer);
      let guard = 0;
      while (inFlight && guard++ < 60) await new Promise((r) => setTimeout(r, 50));
      for (let i = 0; i < 8; i += 1) {
        await tick(true);
        if ([...seen].every((p) => !pidAlive(p))) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      // One last fresh query for any process still alive with our root path.
      const stillByCmd = await findOwnFfmpegByCommandLine();
      const aliveSeen = [...seen].filter((p) => pidAlive(p));
      return {
        seenFfmpegPids: [...seen].sort((a, b) => a - b),
        aliveSeenPids: aliveSeen,
        aliveByCommandLinePids: stillByCmd,
        allExited: aliveSeen.length === 0 && stillByCmd.length === 0,
      };
    },
  };
}

async function checkNoPartialResidue(stemFragment, cancelJobTmpRoot) {
  const leftovers = [];
  const walk = async (dir, depth) => {
    if (depth > 5 || !existsSync(dir)) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.includes('.partial') || e.name.includes(stemFragment)) leftovers.push(p);
    }
  };
  await walk(cancelJobTmpRoot, 0);
  // Also check os.tmpdir() top level for bandori-export dirs matching our job stem.
  const tmpEntries = await fs.readdir(os.tmpdir(), { withFileTypes: true });
  const matchingTmpTop = tmpEntries
    .filter((e) => e.name.startsWith('bandori-export-') && e.name.includes(stemFragment))
    .map((e) => path.join(os.tmpdir(), e.name));
  return { leftoverFilesInJobTmp: leftovers, matchingBandoriTempDirsInOsTmpdir: matchingTmpTop };
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------

const CANCEL_BASE_SPEC = {
  slug: 'abcancelbase',
  bg: BGS.stage,
  bgm: BGMS.normal,
  ops: [
    {
      t: 'setup',
      placements: [
        [tomori, 3],
        [anon, 7],
        [kasumi, 1],
        [tae, 5],
      ],
    },
    ...Array.from({ length: 14 }, (_, i) => [
      {
        t: 'say',
        who: i % 2 === 0 ? tomori : anon,
        text: `取消测试第 ${i + 1} 段台词，保持足够的渲染时长用于中途取消验证。`,
      },
      { t: 'bgm', bgm: i % 3 === 0 ? BGMS.rain : BGMS.normal },
      { t: 'wait', sec: 0.5 },
    ]).flat(),
  ],
};

const RECOVERY_SPEC = {
  slug: 'abrecovery',
  bg: BGS.roomA,
  bgm: BGMS.normal,
  ops: [
    { t: 'setup', placements: [[tomori, 4]] },
    { t: 'say', who: tomori, text: '取消之后的下一条任务，依然要完整导出。' },
    { t: 'bgm', bgm: BGMS.comical },
    { t: 'say', who: tomori, text: '连接与管道句柄都没有被污染。' },
    { t: 'se', se: SES.tap },
    { t: 'wait', sec: 0.5 },
  ],
};

let exitCode = 0;
const wantedCases = CASES.filter((c) =>
  ONLY === null ? true : [...ONLY].some((id) => c.id === id || c.id.startsWith(id)),
);

const log = (...a) => console.log(`[ab ${new Date().toISOString().slice(11, 19)}]`, ...a);

try {
  log(`temp root: ${root}`);
  log(`ffmpeg=${FFMPEG} ffprobe=${FFPROBE} napiSha256=${napiSha256.slice(0, 16)}...`);

  // Preflight ALL story specs (every pair + cancel + recovery) BEFORE any browser runs.
  const prebuiltByCaseId = new Map();
  const preflightSpecsList = [
    ...CASES.map((c) => [c.id, c.spec]),
    ['cancelBase', CANCEL_BASE_SPEC],
    ['recovery', RECOVERY_SPEC],
  ];
  const preflightSummaries = [];
  const preflightFailures = [];
  for (const [label, spec] of preflightSpecsList) {
    const b = buildStoryFromSpec(spec, true);
    if (CASES.some((c) => c.id === label)) prebuiltByCaseId.set(label, b);
    if (b.lint.errorCount > 0 || !b.lint.ok) {
      preflightFailures.push({
        id: label,
        slug: spec.slug,
        errorCount: b.lint.errorCount,
        errors: b.lintErrorDetails,
      });
    }
    preflightSummaries.push({
      id: label,
      slug: spec.slug,
      fps: CASES.find((c) => c.id === label)?.fps ?? null,
      castSize: b.castSize,
      expectedDurationSec: b.expectedDurationSec,
      expectedStoryFrames: b.expectedStoryFrames,
      lint: b.lint,
      preflight: b.preflight,
    });
  }
  summary.offlineCachePreflight = {
    allStoriesSchemaAndLintPassed: preflightFailures.length === 0,
    storyCount: preflightSummaries.length,
    failureCount: preflightFailures.length,
    failures: preflightFailures,
    specs: preflightSummaries,
  };
  await saveSummary();
  if (preflightFailures.length > 0) {
    if (PREFLIGHT_ONLY) {
      console.log(JSON.stringify(summary.offlineCachePreflight, null, 2));
      await fs.rm(root, { recursive: true, force: true });
      process.exit(3);
    }
    throw new Error(
      `Story preflight lint failures (${preflightFailures.length}): ${JSON.stringify(preflightFailures)}`,
    );
  }
  log(
    `preflight OK for ${preflightSummaries.length} story specs (schema + lint 0 ERROR + offline cache files)`,
  );
  if (PREFLIGHT_ONLY) {
    await saveSummary();
    console.log(JSON.stringify(summary.offlineCachePreflight, null, 2));
    await fs.rm(root, { recursive: true, force: true });
    process.exit(0);
  }

  // Separate long-lived adapters so each keeps & reuses its own singleton Chromium browser.
  const cdpAdapter = await makeAdapter({ mode: 'cdp-jpeg' }, outRoot);
  const brgAdapter = await makeAdapter({ mode: 'bridge' }, outRoot);
  adapters.push(cdpAdapter, brgAdapter);

  for (const c of wantedCases) {
    log(`=== ${c.id}: ${c.label} (fps=${c.fps}) ===`);
    const built = prebuiltByCaseId.get(c.id) ?? buildStoryFromSpec(c.spec);
    // Unique jobIds share outRoot so context.outputDir always equals outputDir.
    const pairDirCdp = outRoot;
    const pairDirBrg = outRoot;

    const cdpJobId = `${c.id}cdp`;
    const brgJobId = `${c.id}brg`;

    let rCdp;
    let rBrg;
    if (c.useEnvSwitch) {
      // Real env switch sequential with cleanup; adapters constructed WITHOUT deps.pipelineMode.
      const envCdp = await makeAdapter({}, outRoot);
      adapters.push(envCdp);
      process.env.BANDORI_RENDER_PIPELINE = 'cdp-jpeg';
      try {
        rCdp = await runOneJob(envCdp, built.story, c.fps, cdpJobId, outRoot);
      } finally {
        delete process.env.BANDORI_RENDER_PIPELINE;
      }
      const envBrg = await makeAdapter({}, outRoot);
      adapters.push(envBrg);
      process.env.BANDORI_RENDER_PIPELINE = 'bridge';
      try {
        rBrg = await runOneJob(envBrg, built.story, c.fps, brgJobId, outRoot);
      } finally {
        delete process.env.BANDORI_RENDER_PIPELINE;
      }
      summary.envSwitchCheck = {
        cdpEnvPipeline: rCdp.pipeline,
        brgEnvPipeline: rBrg.pipeline,
        cdpOk: rCdp.pipeline === 'cdp-jpeg' && rCdp.resolved,
        brgOk: rBrg.pipeline === 'bridge' && rBrg.resolved,
      };
    } else if (c.id === 'pair11') {
      // Code default check: adapter constructed with NO pipelineMode and env unset -> must be cdp-jpeg.
      const defaultAdapter = await makeAdapter({}, outRoot);
      adapters.push(defaultAdapter);
      rCdp = await runOneJob(defaultAdapter, built.story, c.fps, cdpJobId, outRoot);
      summary.defaultPipelineCheck = {
        jobId: cdpJobId,
        diagnosticsPipeline: rCdp.pipeline,
        resolved: rCdp.resolved,
        ok: rCdp.pipeline === 'cdp-jpeg' && rCdp.resolved,
      };
      rBrg = await runOneJob(brgAdapter, built.story, c.fps, brgJobId, pairDirBrg);
    } else {
      // Run sequentially so CPU contention does not slow wall times and logs stay clean.
      rCdp = await runOneJob(cdpAdapter, built.story, c.fps, cdpJobId, pairDirCdp);
      rBrg = await runOneJob(brgAdapter, built.story, c.fps, brgJobId, pairDirBrg);
    }

    const pairRecord = {
      id: c.id,
      label: c.label,
      fps: c.fps,
      castSize: built.castSize,
      expectedStoryFrames: built.expectedStoryFrames,
      expectedDurationSec: built.expectedDurationSec,
      lint: built.lint,
      preflight: built.preflight,
      cdp: {
        resolved: rCdp.resolved,
        error: rCdp.error,
        wallMs: rCdp.wallMs,
        pipeline: rCdp.pipeline,
        totalFrames: rCdp.totalFrames,
        jobTmpEmpty: rCdp.jobTmpLeftovers.length === 0,
        warnings: rCdp.diag?.warnings ?? [],
        bgmTracks: rCdp.diag?.bgmTracks ?? null,
        seTracks: rCdp.diag?.seTracks ?? null,
        bgmSpanCount: rCdp.diag?.bgmSpanCount ?? null,
        ttsUnconfiguredVoiceLines: rCdp.diag?.ttsUnconfiguredVoiceLines ?? null,
        ttsOkLines: rCdp.diag?.ttsOkLines ?? null,
        webglRenderer: rCdp.diag?.webglRenderer ?? null,
      },
      bridge: {
        resolved: rBrg.resolved,
        error: rBrg.error,
        wallMs: rBrg.wallMs,
        pipeline: rBrg.pipeline,
        totalFrames: rBrg.totalFrames,
        bridgePipe: rBrg.bridgePipe,
        jobTmpEmpty: rBrg.jobTmpLeftovers.length === 0,
        warnings: rBrg.diag?.warnings ?? [],
        bgmTracks: rBrg.diag?.bgmTracks ?? null,
        seTracks: rBrg.diag?.seTracks ?? null,
        bgmSpanCount: rBrg.diag?.bgmSpanCount ?? null,
      },
    };

    if (
      rCdp.resolved &&
      rBrg.resolved &&
      rCdp.finalExists &&
      rBrg.finalExists &&
      rCdp.pipeline === 'cdp-jpeg' &&
      rBrg.pipeline === 'bridge'
    ) {
      try {
        const mBrg = await measureOutput(rBrg.finalMp4, c.fps);
        const mCdp = await measureOutput(rCdp.finalMp4, c.fps);
        pairRecord.bridge.media = mBrg;
        pairRecord.cdp.media = mCdp;

        const nMin = Math.max(
          1,
          Math.min(
            mBrg.video.nbReadFrames || mBrg.video.nbFrames || 1,
            mCdp.video.nbReadFrames || mCdp.video.nbFrames || 1,
          ),
        );
        const psnr = await measurePsnr(rBrg.finalMp4, rCdp.finalMp4, nMin);
        const pcmBrg = await decodeMono8k(rBrg.finalMp4, `${c.id}-brg`);
        const pcmCdp = await decodeMono8k(rCdp.finalMp4, `${c.id}-cdp`);
        const totalAudioSec = Math.min(pcmBrg.length, pcmCdp.length) / 8000;
        const lagGlobal = bestLagCorr(pcmCdp, pcmBrg, 0, totalAudioSec, 80);
        const win1 = bestLagCorr(pcmCdp, pcmBrg, totalAudioSec * 0.08, totalAudioSec * 0.22, 80);
        const win2 = bestLagCorr(pcmCdp, pcmBrg, totalAudioSec * 0.38, totalAudioSec * 0.24, 80);
        const win3 = bestLagCorr(pcmCdp, pcmBrg, totalAudioSec * 0.7, totalAudioSec * 0.24, 80);

        const minFrames = nMin;
        const pngIdxs = [
          0,
          Math.max(0, Math.floor((minFrames - 1) / 2)),
          Math.max(0, minFrames - 2),
        ];
        const pngs = [];
        for (let k = 0; k < pngIdxs.length; k += 1) {
          const tag = ['first', 'mid', 'secondLast'][k];
          pngs.push({
            which: 'cdp',
            tag,
            ...(await extractPng(rCdp.finalMp4, pngIdxs[k], `${c.id}-cdp-${tag}`)),
          });
          pngs.push({
            which: 'bridge',
            tag,
            ...(await extractPng(rBrg.finalMp4, pngIdxs[k], `${c.id}-bridge-${tag}`)),
          });
        }

        const frameDiff = (mBrg.video.nbReadFrames || 0) - (mCdp.video.nbReadFrames || 0);
        pairRecord.comparison = {
          comparedFrames: nMin,
          frameDiffBridgeMinusCdp: frameDiff,
          psnr,
          audioLagGlobal: lagGlobal,
          audioLagWindows: { early: win1, mid: win2, late: win3 },
          meanVolumeDiffDb:
            mBrg.volume.meanDb !== null && mCdp.volume.meanDb !== null
              ? Number(Math.abs(mBrg.volume.meanDb - mCdp.volume.meanDb).toFixed(3))
              : null,
          maxVolumeDiffDb:
            mBrg.volume.maxDb !== null && mCdp.volume.maxDb !== null
              ? Number(Math.abs(mBrg.volume.maxDb - mCdp.volume.maxDb).toFixed(3))
              : null,
          durationSecRatioBridgeOverCdp: mCdp.formatDurationSec
            ? Number(((mBrg.formatDurationSec ?? 0) / mCdp.formatDurationSec).toFixed(4))
            : null,
          expectedDurationSec: pairRecord.expectedDurationSec,
          expectedVideoFrames: Math.round((pairRecord.expectedStoryFrames * c.fps) / 60),
          expectedVsActualSecRatio:
            pairRecord.expectedDurationSec > 0
              ? Number(((mBrg.formatDurationSec ?? 0) / pairRecord.expectedDurationSec).toFixed(4))
              : null,
          pngs,
          checks: {
            durationRatioSane:
              (mBrg.formatDurationSec ?? 0) / pairRecord.expectedDurationSec >= 0.85 &&
              (mBrg.formatDurationSec ?? 0) / pairRecord.expectedDurationSec <= 1.15,
            bothStreamsPresent: true,
            rateExactBoth: mBrg.rateExact && mCdp.rateExact,
            avgRateExactBoth: mBrg.avgRateExact && mCdp.avgRateExact,
            frameDiffLe2: Math.abs(frameDiff) <= 2,
            frameDiffZero: frameDiff === 0,
            pipeFramesEqualSummary:
              mBrg.video.nbReadFrames ===
              (rBrg.bridgePipe?.writtenFrames ?? mBrg.video.nbReadFrames),
            noPipeCountMismatchWarning: !(pairRecord.bridge.warnings ?? []).some((w) =>
              String(w).includes('bridge_frame_count_mismatch'),
            ),
            avDurationWithinLimit:
              mBrg.avDurationDiffSec <= mBrg.avDiffLimitSec &&
              mCdp.avDurationDiffSec <= mCdp.avDiffLimitSec,
            nonSilentBoth: mBrg.nonSilent && mCdp.nonSilent,
            psnrAbove30: (psnr.averageDb ?? 0) >= 30,
            psnrAbove20: (psnr.averageDb ?? 0) >= 20,
            maxVolCdpLeMinus1: (mCdp.volume.maxDb ?? 0) <= -1.0,
            maxVolBrgLeMinus1: (mBrg.volume.maxDb ?? 0) <= -1.0,
            audioAligned:
              Math.max(Math.abs(win1.lagMs), Math.abs(win2.lagMs), Math.abs(win3.lagMs)) < 50,
            bgmSeTracksMatch:
              pairRecord.cdp.bgmTracks === pairRecord.bridge.bgmTracks &&
              pairRecord.cdp.seTracks === pairRecord.bridge.seTracks &&
              pairRecord.cdp.bgmSpanCount === pairRecord.bridge.bgmSpanCount,
          },
        };
        // On strong-motion pair05 also measure a cdp-jpeg self-repeat control PSNR
        // (a second independent cdp-jpeg export vs the first) to contextualize motion-frame PSNR.
        if (c.id === 'pair05') {
          const ctrlJobId = `${c.id}cdp2`;
          const rCdp2 = await runOneJob(cdpAdapter, built.story, c.fps, ctrlJobId, outRoot);
          if (rCdp2.resolved && rCdp2.finalExists) {
            const ctrlPsnr = await measurePsnr(rCdp2.finalMp4, rCdp.finalMp4, nMin);
            pairRecord.cdpSelfControl = {
              jobId: ctrlJobId,
              resolved: true,
              frames: rCdp2.totalFrames,
              psnrCdp2VsCdp1: ctrlPsnr,
            };
            if (!KEEP_MP4) await fs.rm(rCdp2.finalMp4, { force: true }).catch(() => undefined);
            log(
              `${c.id} control PSNR(cdp2 vs cdp1)=${ctrlPsnr.averageDb} dB (min=${ctrlPsnr.minDb})`,
            );
          } else {
            pairRecord.cdpSelfControl = { resolved: false, error: rCdp2.error };
          }
        }

        log(
          `${c.id}: frames cdp=${mCdp.video.nbReadFrames} brg=${mBrg.video.nbReadFrames} (diff=${frameDiff}) rate=${mBrg.video.rFrameRate} PSNR=${psnr.averageDb}dB(min=${psnr.minDb}) volMax(cdp/brg)=${mCdp.volume.maxRaw}/${mBrg.volume.maxRaw} lagMs=${lagGlobal.lagMs} windows=${win1.lagMs}/${win2.lagMs}/${win3.lagMs} avDiff(brg)=${mBrg.avDurationDiffSec}s`,
        );
      } catch (err) {
        pairRecord.measureError = String(err?.stack ?? err);
        pairRecord.checksError = true;
        summary.failures.push({ scope: `${c.id} measure`, error: pairRecord.measureError });
        log(`${c.id} measure ERROR: ${err?.message ?? err}`);
      } finally {
        if (!KEEP_MP4) {
          await fs.rm(rCdp.finalMp4, { force: true }).catch(() => undefined);
          await fs.rm(rBrg.finalMp4, { force: true }).catch(() => undefined);
        }
      }
    } else {
      pairRecord.failedToExport = true;
      summary.failures.push({
        scope: `${c.id} export`,
        cdpResolved: rCdp.resolved,
        cdpError: rCdp.error,
        brgResolved: rBrg.resolved,
        brgError: rBrg.error,
      });
      log(
        `${c.id} EXPORT FAILED cdp=${rCdp.resolved} (${rCdp.error}) brg=${rBrg.resolved} (${rBrg.error})`,
      );
    }

    summary.pairs.push(pairRecord);
    await saveSummary();
  }

  // -------------------------------------------------------------------------
  // Cancellation matrix (4 distinct modes) — each on a fresh bridge adapter,
  // followed by a normal short 'bridge' export on the SAME adapter instance.
  // -------------------------------------------------------------------------

  if (!SKIP_CANCELS) {
    const cancelStory = buildStoryFromSpec(CANCEL_BASE_SPEC);
    const recoveryStory = buildStoryFromSpec(RECOVERY_SPEC);

    const scenarios = [
      {
        id: 'cancel-1-abort-early-render',
        desc: 'external AbortController.abort() ~2.0s after rendering phase starts',
        setup: (ctx) => {
          ctx.hooks.onReport = (ev, wallMs) => {
            if (ev?.type === 'phase' && ev.phase === 'rendering' && ctx.renderStartWall === null) {
              ctx.renderStartWall = wallMs;
              ctx.timer = setTimeout(() => ctx.abort('external abort ~2.0s into render'), 2_000);
            }
          };
        },
      },
      {
        id: 'cancel-2-abort-at-progress-30pct',
        desc: 'external AbortController.abort() on first progress event reaching ~30% of estimatedTotalFrames',
        setup: (ctx) => {
          ctx.hooks.onReport = (ev) => {
            if (
              !ctx.triggered &&
              ev?.type === 'progress' &&
              typeof ev.frame === 'number' &&
              ev.frame >= 35
            ) {
              ctx.triggered = true;
              ctx.abort(`external abort at progress frame=${ev.frame}`);
            }
          };
        },
      },
      {
        id: 'cancel-3-hard-browser-kill',
        desc: "hard taskkill /PID <ownBrowserPid> /T /F of this job's own Chromium process tree ~3.0s into render",
        setup: (ctx) => {
          ctx.trackBrowserPid = true;
          ctx.hooks.onReport = (ev, wallMs) => {
            if (ev?.type === 'phase' && ev.phase === 'rendering' && ctx.renderStartWall === null) {
              ctx.renderStartWall = wallMs;
              ctx.timer = setTimeout(() => ctx.killOwnBrowser(), 3_000);
            }
          };
        },
      },
      {
        id: 'cancel-4-abort-during-audio-mux',
        desc: 'external AbortController.abort() 80ms after entering encoding (audio mix & mux) phase',
        setup: (ctx) => {
          ctx.hooks.onReport = (ev) => {
            if (!ctx.triggered && ev?.type === 'phase' && ev.phase === 'encoding') {
              ctx.triggered = true;
              ctx.timer = setTimeout(() => ctx.abort('external abort during audio mux'), 80);
            }
          };
        },
      },
    ];

    for (const sc of scenarios) {
      log(`=== ${sc.id}: ${sc.desc} ===`);
      const cRoot = path.join(root, sc.id);
      const cOut = path.join(cRoot, 'out');
      const cTmp = path.join(cRoot, 'job-tmp');
      await fs.mkdir(cOut, { recursive: true });
      await fs.mkdir(cTmp, { recursive: true });

      const jobId = sc.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 20) + 'job';
      const expectedFinal = path.join(cOut, `${jobId}.mp4`);
      let browserPid = null;
      let launchedBrowsers = 0;
      activeLaunchTracker = (b) => {
        launchedBrowsers += 1;
        if (browserPid === null || sc.id === 'cancel-3-hard-browser-kill') browserPid = b.pid;
      };

      const poller = await startFfmpegPoller();
      const adapter = await makeAdapter({ mode: 'bridge' }, cOut, cTmp);
      adapters.push(adapter);

      const ctx = {
        hooks: {},
        renderStartWall: null,
        triggered: false,
        timer: null,
        ctrl: new AbortController(),
        trackBrowserPid: false,
      };
      ctx.abort = (why) => {
        ctx.triggered = true;
        ctx.abortWhy = why;
        ctx.ctrl.abort(new Error(why));
      };
      ctx.killOwnBrowser = async () => {
        // Kill ONLY this test's own launched browser PID tree; NEVER use /IM.
        const targetPid = browserPid;
        ctx.abortedBrowserPid = targetPid;
        ctx.triggered = true;
        if (typeof targetPid === 'number' && targetPid > 0) {
          await new Promise((resolve) => {
            execFile(
              'taskkill',
              ['/PID', String(targetPid), '/T', '/F'],
              { env: { ...process.env, MSYS_NO_PATHCONV: '1' }, windowsHide: true },
              (err) => {
                ctx.taskkillResult = err ? String(err.message) : 'ok';
                resolve();
              },
            );
          });
        }
      };
      sc.setup(ctx);

      const t0 = Date.now();
      const outcome = await adapter
        .execute(
          { story: cancelStory.story, video: { fps: 30 } },
          {
            jobId,
            signal: ctx.ctrl.signal,
            report: (ev) => ctx.hooks.onReport?.(ev, Date.now() - t0),
          },
        )
        .then(
          (v) => ({ resolved: true, v }),
          (e) => ({ resolved: false, error: String(e?.message ?? e) }),
        );
      const wallMs = Date.now() - t0;
      if (ctx.timer) clearTimeout(ctx.timer);

      const pollerResult = await poller.stopAndVerify();
      await new Promise((r) => setTimeout(r, 400));

      const residue = await checkNoPartialResidue(jobId, cTmp);
      const cOutFiles = existsSync(cOut) ? await fs.readdir(cOut) : [];
      const mp4InOut = cOutFiles.filter((f) => f.toLowerCase().endsWith('.mp4'));
      const tmpDirAfter = existsSync(cTmp) ? await fs.readdir(cTmp) : [];

      const cancelRecord = {
        id: sc.id,
        desc: sc.desc,
        wallMs,
        abortedBrowserPid: ctx.abortedBrowserPid ?? null,
        taskkillResult: ctx.taskkillResult ?? null,
        abortWhy: ctx.abortWhy ?? null,
        executeResolved: outcome.resolved,
        executeRejected: !outcome.resolved,
        errorMessage: outcome.error ?? null,
        expectedFinalPath: expectedFinal,
        finalMp4Exists: existsSync(expectedFinal),
        anyMp4InOutputDir: mp4InOut,
        jobTempDirEntries: tmpDirAfter,
        residue,
        ffmpegProcesses: pollerResult,
        launchedBrowsersBeforeRecovery: launchedBrowsers,
        checks: {
          executeRejected: !outcome.resolved,
          finalMp4Absent: !existsSync(expectedFinal),
          noMp4InOutputDir: mp4InOut.length === 0,
          jobTempCleaned: tmpDirAfter.length === 0 && residue.leftoverFilesInJobTmp.length === 0,
          noMatchingBandoriTempDirsInOsTmpdir:
            residue.matchingBandoriTempDirsInOsTmpdir.length === 0,
          ffmpegChildrenAllExited: pollerResult.allExited,
          didTriggerMidRun: ctx.triggered === true,
        },
      };

      // Recovery: run a normal short bridge export on the SAME adapter instance (and same pipeApi).
      log(
        `${sc.id}: cancelled (rejected=${cancelRecord.executeRejected}, ffmpegExited=${pollerResult.allExited}, tmpClean=${cancelRecord.checks.jobTempCleaned}); running recovery bridge export on same adapter...`,
      );
      const recoveryJobId = `${jobId}rec`;
      const recoveryOut = path.join(cRoot, 'recovery-out');
      await fs.mkdir(recoveryOut, { recursive: true });
      // Adapter's outputDir is cOut; jobId unique and cOut emptiness was checked above.
      const recPoller = await startFfmpegPoller();
      const rRec = await runOneJob(adapter, recoveryStory.story, 24, recoveryJobId, cOut, {
        jobTmpCheckDir: cTmp,
      });
      const recPollerRes = await recPoller.stopAndVerify();
      let recMedia = null;
      if (rRec.resolved && rRec.finalExists) {
        recMedia = await measureOutput(rRec.finalMp4, 24);
        await fs.rm(rRec.finalMp4, { force: true }).catch(() => undefined);
      }
      await fs.rm(recoveryOut, { recursive: true, force: true }).catch(() => undefined);

      cancelRecord.recovery = {
        ranOnSameAdapter: true,
        resolved: rRec.resolved,
        error: rRec.error,
        wallMs: rRec.wallMs,
        pipeline: rRec.pipeline,
        totalFrames: rRec.totalFrames,
        launchedBrowsersAfterRecovery: launchedBrowsers,
        ffmpegProcesses: recPollerRes,
        media: recMedia
          ? {
              videoCodec: recMedia.video.codec,
              width: recMedia.video.width,
              height: recMedia.video.height,
              rFrameRate: recMedia.video.rFrameRate,
              nbReadFrames: recMedia.video.nbReadFrames,
              maxVolumeRaw: recMedia.volume.maxRaw,
              nonSilent: recMedia.nonSilent,
              rateExact: recMedia.rateExact,
            }
          : null,
        checks: {
          resolvedAndCleanBridge:
            rRec.resolved && rRec.pipeline === 'bridge' && rRec.jobTmpLeftovers.length === 0,
          rateAndFramesOk:
            recMedia !== null &&
            recMedia.rateExact &&
            Math.abs(
              recMedia.video.nbReadFrames -
                Math.round((recoveryStory.expectedStoryFrames * 24) / 60),
            ) <= 2,
          nonSilent: recMedia !== null && recMedia.nonSilent,
          ffmpegCleanAfter: recPollerRes.allExited,
        },
      };

      summary.cancels.push(cancelRecord);
      await saveSummary();
      log(
        `${sc.id} recovery resolved=${rRec.resolved} frames=${recMedia?.video.nbReadFrames} rate=${recMedia?.rFrameRate ?? recMedia?.video?.rFrameRate}`,
      );
    }
  }

  const allPairChecksOk = summary.pairs.every((p) => {
    if (p.failedToExport || p.measureError || !p.comparison) return false;
    const c = p.comparison.checks;
    return (
      c.rateExactBoth &&
      c.avgRateExactBoth &&
      c.frameDiffLe2 &&
      c.avDurationWithinLimit &&
      c.nonSilentBoth &&
      c.psnrAbove20 &&
      c.audioAligned &&
      c.bgmSeTracksMatch &&
      c.durationRatioSane
    );
  });
  const allCancelChecksOk = summary.cancels.every(
    (c) =>
      Object.values(c.checks).every(Boolean) && Object.values(c.recovery.checks).every(Boolean),
  );
  summary.overall = {
    pairCount: summary.pairs.length,
    completedPairs: summary.pairs.filter((p) => !p.failedToExport && p.comparison).length,
    cancelCount: summary.cancels.length,
    allPairChecksOk,
    allCancelChecksOk,
    defaultStillCdpJpeg: summary.defaultPipelineCheck?.ok ?? null,
    envSwitchOk: summary.envSwitchCheck === null || summary.envSwitchCheck.brgOk,
  };
  summary.finishedAtIso = new Date().toISOString();
  await saveSummary();
  log(`SUMMARY: ${JSON.stringify(summary.overall)}`);
  log(`SUMMARY JSON: ${summaryPath}`);
  log(`PNG DIR: ${pngRoot}`);
  if (!allPairChecksOk || !allCancelChecksOk) exitCode = 1;
} catch (err) {
  console.error(`[ab FATAL] ${err?.stack ?? err}`);
  summary.fatalError = String(err?.stack ?? err);
  summary.finishedAtIso = new Date().toISOString();
  await saveSummary().catch(() => undefined);
  if (PREFLIGHT_ONLY) await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  exitCode = 2;
} finally {
  process.env.BANDORI_RENDER_PIPELINE = origPipelineEnv ?? 'cdp-jpeg';
  if (origPipelineEnv === undefined) delete process.env.BANDORI_RENDER_PIPELINE;
  if (origFfmpegPathEnv === undefined) delete process.env.BANDORI_FFMPEG_PATH;
  else process.env.BANDORI_FFMPEG_PATH = origFfmpegPathEnv;
  for (const a of adapters) {
    try {
      await a.dispose?.();
    } catch {
      // ignore
    }
  }
  for (const b of [...browsers]) {
    try {
      await b.close();
    } catch {
      // ignore
    }
  }
  // Clean any leftover job-tmp directories that should already be empty (our own root only).
  await fs.rm(jobTmpRoot, { recursive: true, force: true }).catch(() => undefined);
}

process.exit(exitCode);

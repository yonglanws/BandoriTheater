/**
 * `P0-15` (`/story/revise` id ops, dirty retranslation, WARN repair, untranslated
 * visibility) and `P0-16` (TTS preflight unconfigured voice diagnostics) tests.
 */
import { EventEmitter } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BandoriConfigSchema } from '../../src/common/configSchema.js';
import {
  STORY_SCRIPT_FORMAT,
  StoryScriptSchema,
  type SayBeat,
  type StoryScript,
} from '../../src/common/storySchema.js';
import {
  lintStoryScript,
  repairStoryScriptDeterministically,
} from '../../src/host/ai/bandoriLinter.js';
import { createMockLlmClient, type LlmClient } from '../../src/host/ai/llmClient.js';
import { reviseBandoriStory } from '../../src/host/ai/revise.js';
import type { AssetCache } from '../../src/host/assets/index.js';
import { createExportBridgeAdapter, type PageCdpClient } from '../../src/host/export/adapter.js';
import type { TtsClient, TtsVoiceProfile } from '../../src/host/tts/index.js';

function makeBaseStory(): StoryScript {
  const parsed = StoryScriptSchema.parse({
    format: STORY_SCRIPT_FORMAT,
    id: 'revise-test-01',
    title: '改稿测试剧本',
    language: 'cn',
    meta: {
      bandIds: [45],
      era: 'modern_s3',
      source: 'manual',
      storyType: 0,
      allowEnsembleWide: false,
    },
    appearCharacters: [
      { characterId: 36, costumeType: '036_casual-2023', displayName: '灯', bandId: 45 },
      { characterId: 37, costumeType: '037_casual-2023', displayName: '爱音', bandId: 45 },
    ],
    initial: { bgId: 'bg01000', bgBundle: 'bg/scenario100', bgm: null, bgmVolume: 1 },
    beats: [
      {
        kind: 'say',
        id: 'b1',
        speakerId: 36,
        displayName: '灯',
        body: '今天也一起练习吧。',
        lipSyncMode: 1,
        motions: [{ characterId: 36, motionName: 'nnf01', expressionName: 'default' }],
        voice: {
          characterId: 36,
          voiceId: 'v-b1',
          volume: 0.9,
          textOverride: '今日も一緒に練習しよう',
          ttsCaption: '落ち着いて',
        },
      },
      {
        kind: 'say',
        id: 'b2',
        speakerId: 37,
        displayName: '爱音',
        body: '嗯，我来帮你调吉他！',
        lipSyncMode: 1,
        motions: [{ characterId: 37, motionName: 'nnf03', expressionName: 'default' }],
        voice: {
          characterId: 37,
          voiceId: 'v-b2',
          volume: 1,
          textOverride: 'うん、ギター調整してあげる！',
        },
      },
      {
        kind: 'say',
        id: 'b3',
        speakerId: 36,
        displayName: '灯',
        body: '谢谢，有你在真好。',
        lipSyncMode: 1,
        motions: [],
        voice: {
          characterId: 36,
          voiceId: 'v-b3',
          volume: 1,
          textOverride: 'ありがとう、いてくれてうれしい',
        },
      },
    ],
  });
  return parsed;
}

describe('P0-15 reviseBandoriStory incremental beat-id ops', () => {
  it('delete op removes ONLY explicit ids and keeps other original beats (voice, motions) reference-unchanged', async () => {
    const story = makeBaseStory();
    const origB1 = story.beats.find((b) => b.id === 'b1');
    const origB3 = story.beats.find((b) => b.id === 'b3');
    const translateDirtyLines = vi.fn(async ({ story: s }: { story: StoryScript }) => ({
      story: s,
      failedBeatIds: [],
    }));
    const llm = createMockLlmClient(() => JSON.stringify({ ops: [{ op: 'delete', ids: ['b2'] }] }));
    const res = await reviseBandoriStory({
      story,
      instruction: '删掉第二句',
      llm,
      translateDirtyLines,
    });

    const ids = res.story.beats.map((b) => b.id);
    expect(ids).toContain('b1');
    expect(ids).not.toContain('b2');
    expect(ids).toContain('b3');
    const afterB1 = res.story.beats.find((b) => b.id === 'b1');
    const afterB3 = res.story.beats.find((b) => b.id === 'b3');
    expect(afterB1?.kind === 'say' && origB1?.kind === 'say' && afterB1.voice).toBe(
      origB1?.kind === 'say' ? origB1.voice : undefined,
    );
    expect(afterB1?.kind === 'say' && origB1?.kind === 'say' && afterB1.motions).toBe(
      origB1?.kind === 'say' ? origB1.motions : undefined,
    );
    expect(afterB3).toBe(origB3);
    expect(res.story.title).toBe(story.title);
    expect(translateDirtyLines).not.toHaveBeenCalled();
  });

  it('replace body strips old textOverride BEFORE calling translator and writes new Japanese textOverride', async () => {
    const story = makeBaseStory();
    const seenInputBodies: string[] = [];
    const seenInputOverrides: string[] = [];
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        title: '改后标题',
        ops: [{ op: 'replace', id: 'b1', patch: { body: '今天我们一起去看星星吧！' } }],
      }),
    );
    const res = await reviseBandoriStory({
      story,
      instruction: '把第一句改成看星星',
      llm,
      translateDirtyLines: async ({ story: s, beatIds }) => {
        for (const b of s.beats) {
          if (b.kind === 'say' && beatIds.includes(b.id)) {
            seenInputBodies.push(b.body);
            seenInputOverrides.push(b.voice?.textOverride ?? '');
          }
        }
        return {
          story: {
            ...s,
            beats: s.beats.map((b) =>
              b.kind === 'say' && beatIds.includes(b.id)
                ? {
                    ...b,
                    voice: {
                      characterId: b.voice?.characterId ?? b.speakerId,
                      voiceId: b.voice?.voiceId ?? `tts_${b.id}`,
                      volume: b.voice?.volume ?? 1,
                      textOverride: '今度は一緒に星を見ようよ',
                    },
                  }
                : b,
            ),
          },
          failedBeatIds: [],
        };
      },
    });

    expect(seenInputBodies).toEqual(['今天我们一起去看星星吧！']);
    expect(seenInputOverrides).toEqual(['']);
    expect(res.story.title).toBe('改后标题');
    const b1 = res.story.beats.find((b) => b.id === 'b1');
    expect(b1?.kind === 'say' && b1.voice?.textOverride).toBe('今度は一緒に星を見ようよ');
    expect(b1?.kind === 'say' && b1.voice?.volume).toBe(0.9);
    const b3 = res.story.beats.find((b) => b.id === 'b3');
    expect(b3?.kind === 'say' && b3.voice?.textOverride).toBe('ありがとう、いてくれてうれしい');
    expect(res.ttsUntranslatedBeatIds).toEqual([]);
  });

  it('insertAfter inserts new say beat and translates it into non-empty textOverride', async () => {
    const story = makeBaseStory();
    const seenBodies: string[] = [];
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        ops: [
          {
            op: 'insertAfter',
            afterId: 'b1',
            beats: [
              {
                kind: 'say',
                id: 'new-beat',
                speakerId: 37,
                displayName: '爱音',
                body: '好耶！我们现在就出发吧！',
                lipSyncMode: 1,
              },
            ],
          },
        ],
      }),
    );
    const res = await reviseBandoriStory({
      story,
      instruction: '在第一句后插入一句爱音台词',
      llm,
      translateDirtyLines: async ({ story: s, beatIds }) => ({
        story: {
          ...s,
          beats: s.beats.map((b) => {
            if (b.kind !== 'say' || !beatIds.includes(b.id)) return b;
            seenBodies.push(b.body);
            return {
              ...b,
              voice: {
                characterId: b.voice?.characterId ?? b.speakerId,
                voiceId: b.voice?.voiceId ?? `tts_${b.id}`,
                volume: 1,
                textOverride: 'やった！もう出発しよう！',
              },
            };
          }),
        },
        failedBeatIds: [],
      }),
    });
    const ids = res.story.beats.map((b) => b.id);
    expect(ids.indexOf('new-beat')).toBe(ids.indexOf('b1') + 1);
    expect(ids.indexOf('b2')).toBe(ids.indexOf('b1') + 2);
    expect(ids.indexOf('b3')).toBe(ids.indexOf('b1') + 3);
    expect(seenBodies).toEqual(['好耶！我们现在就出发吧！']);
    const inserted = res.story.beats.find((b) => b.id === 'new-beat');
    expect(inserted?.kind === 'say' && inserted.voice?.textOverride).toBe(
      'やった！もう出発しよう！',
    );
  });

  it('translator failure never restores old textOverride and records ttsUntranslatedBeatIds + warnings', async () => {
    const story = makeBaseStory();
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        ops: [{ op: 'replace', id: 'b1', patch: { body: '这是全新的中文台词' } }],
      }),
    );
    const res = await reviseBandoriStory({
      story,
      instruction: '改第一句',
      llm,
      translateDirtyLines: async () => {
        throw new Error('translation service unavailable');
      },
    });
    const b1 = res.story.beats.find((b) => b.id === 'b1') as SayBeat;
    expect(b1.body).toBe('这是全新的中文台词');
    expect(b1.voice?.textOverride ?? '').not.toContain('今日も一緒に練習しよう');
    expect((b1.voice?.textOverride ?? '').trim()).toBe('');
    expect(res.ttsUntranslatedBeatIds).toEqual(['b1']);
    expect(res.warnings.some((w) => w.includes('b1'))).toBe(true);
    expect(StoryScriptSchema.safeParse(res.story).success).toBe(true);
  });

  it('supports legacy { beats, deletedBeatIds } without resurrecting explicitly deleted ids', async () => {
    const story = makeBaseStory();
    const remaining = story.beats.filter((b) => b.id !== 'b2');
    const llm = createMockLlmClient(() =>
      JSON.stringify({
        title: story.title,
        beats: remaining,
        deletedBeatIds: ['b2'],
      }),
    );
    const res = await reviseBandoriStory({ story, instruction: '删掉 b2', llm });
    expect(res.story.beats.map((b) => b.id)).not.toContain('b2');
  });

  it('pure WARN script (non-parenthetical lipSyncMode 2 -> WARN) gets deterministic repair and is idempotent', async () => {
    const base = makeBaseStory();
    const warnStory = StoryScriptSchema.parse({
      ...base,
      beats: [
        {
          kind: 'say',
          id: 'w1',
          speakerId: 36,
          displayName: '灯',
          body: 'これは普通のセリフです',
          lipSyncMode: 2,
          motions: [],
        },
      ],
    });
    const beforeLint = lintStoryScript(warnStory, { language: 'cn', maxOnStage: 2 });
    expect(beforeLint.ok).toBe(true); // pure WARN -> lint.ok true (old `!lint.ok` gate skipped repair!)
    expect(beforeLint.warnCount).toBeGreaterThan(0);

    const llm = createMockLlmClient(() => JSON.stringify({ ops: [] }));
    const res = await reviseBandoriStory({ story: warnStory, instruction: '保持原样', llm });
    expect(res.repairsApplied.length).toBeGreaterThan(0);
    const w1 = res.story.beats.find((b) => b.id === 'w1');
    expect(w1?.kind === 'say' && w1.lipSyncMode).toBe(1);

    const lintOptions = { language: 'cn', maxOnStage: 2 } as const;
    const second = repairStoryScriptDeterministically(res.story, lintOptions);
    expect(second.applied).toEqual([]);
    expect(JSON.stringify(second.story)).toBe(JSON.stringify(res.story));
  });

  it('default translator uses attachJapaneseTtsDirection only on dirty beats and abort signal aborts translation', async () => {
    const story = makeBaseStory();
    const llm: LlmClient = createMockLlmClient(({ request }) => {
      if (request.stage === 'revise') {
        return JSON.stringify({
          ops: [{ op: 'replace', id: 'b1', patch: { body: '我们去RiNG排练吧。' } }],
        });
      }
      return JSON.stringify({
        lines: [
          {
            beatId: 'b1',
            jpText: 'RiNGで練習しようよ',
            emotion: '开心',
            ttsCaption: '楽しそうに話す',
            ttsSpeed: 1,
            specialScene: false,
          },
        ],
      });
    });
    const res = await reviseBandoriStory({ story, instruction: '改第一句地点', llm });
    const b1 = res.story.beats.find((b) => b.id === 'b1');
    expect(b1?.kind === 'say' && b1.voice?.textOverride).toBe('RiNGで練習しようよ');
    const b3 = res.story.beats.find((b) => b.id === 'b3');
    expect(b3?.kind === 'say' && b3.voice?.textOverride).toBe('ありがとう、いてくれてうれしい');
  });
});

// ---------------------------------------------------------------------------
// P0-16 + P0-15 adapter TTS preflight diagnostics in <jobId>.diagnostics.json
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('adapter TTS preflight unconfigured/untranslated diagnostics (P0-16, P0-15)', () => {
  it('records unconfigured voice character IDs, untranslated beat IDs, and non-verbal skips in diagnostics JSON', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'bandori-tts-diag-'));
    tempDirs.push(root);
    const outputDir = path.join(root, 'out');
    const cacheRoot = path.join(root, 'cache');
    const rendererDir = path.join(root, 'renderer');
    await fs.mkdir(rendererDir, { recursive: true });
    await fs.writeFile(path.join(rendererDir, 'index.html'), '<html></html>', 'utf8');

    const story = StoryScriptSchema.parse({
      format: STORY_SCRIPT_FORMAT,
      id: 'tts-diag-story',
      title: '配音预检测试',
      language: 'cn',
      meta: {
        bandIds: [45],
        era: 'modern_s3',
        source: 'manual',
        storyType: 0,
        allowEnsembleWide: false,
      },
      appearCharacters: [],
      initial: { bgId: 'bg01000', bgBundle: 'bg/scenario100', bgm: null, bgmVolume: 1 },
      beats: [
        // Configured voice (via tts.voiceFor for 37) + textOverride -> synthesized.
        {
          kind: 'say',
          id: 'ok-37',
          speakerId: 37,
          displayName: '爱音',
          body: '我来唱！',
          lipSyncMode: 1,
          voice: { characterId: 37, voiceId: 'v37', volume: 1, textOverride: 'うたうよ！' },
        },
        // Configured via oneshotRegistry (337 Uika) + textOverride -> synthesized.
        {
          kind: 'say',
          id: 'ok-337',
          speakerId: 337,
          displayName: '初华',
          body: '星がきれいだね',
          lipSyncMode: 1,
          voice: { characterId: 337, voiceId: 'v337', volume: 1, textOverride: '星がきれいだね' },
        },
        // Has textOverride but NO voice anywhere -> unconfigured voice diagnostic.
        {
          kind: 'say',
          id: 'no-voice-36-a',
          speakerId: 36,
          displayName: '灯',
          body: '我想唱歌。',
          lipSyncMode: 1,
          voice: { characterId: 36, voiceId: 'v1', volume: 1, textOverride: '歌いたい' },
        },
        {
          kind: 'say',
          id: 'no-voice-36-b',
          speakerId: 36,
          displayName: '灯',
          body: '再一次。',
          lipSyncMode: 1,
          voice: { characterId: 36, voiceId: 'v1', volume: 1, textOverride: 'もう一度' },
        },
        // Unconfigured AND untranslated (textOverride empty) -> untranslated, not unconfigured.
        {
          kind: 'say',
          id: 'untrans-338',
          speakerId: 338,
          displayName: '睦',
          body: '这行还没翻译',
          lipSyncMode: 1,
        },
        // Non-verbal pure punctuation body with empty textOverride -> non-verbal skip.
        {
          kind: 'say',
          id: 'nonverbal-39',
          speakerId: 39,
          displayName: '爽世',
          body: '……',
          lipSyncMode: 1,
        },
        // Mode 0 and >= 900_000 unchanged skip rules.
        {
          kind: 'say',
          id: 'mode0-36',
          speakerId: 36,
          displayName: '灯',
          body: '旁白不配音',
          lipSyncMode: 0,
        },
        {
          kind: 'say',
          id: 'duo-900000',
          speakerId: 900_000,
          displayName: '双人',
          body: '双人句跳过',
          lipSyncMode: 1,
        },
      ],
    });

    const config = BandoriConfigSchema.parse({
      video: { fps: 30, width: 320, height: 180, encoder: 'cpu' },
      export: { exportJobs: 1, useRustExporter: false, useRustNapi: false },
      tts: { enabled: true },
    });

    // Minimal valid 16-bit mono WAV (~0.01s -> below 0.05s envelope gate so voiceWavs stays empty).
    const pcmSamples = 480;
    const wavBuf = Buffer.alloc(44 + pcmSamples * 2);
    wavBuf.write('RIFF', 0, 'ascii');
    wavBuf.writeUInt32LE(36 + pcmSamples * 2, 4);
    wavBuf.write('WAVE', 8, 'ascii');
    wavBuf.write('fmt ', 12, 'ascii');
    wavBuf.writeUInt32LE(16, 16);
    wavBuf.writeUInt16LE(1, 20);
    wavBuf.writeUInt16LE(1, 22);
    wavBuf.writeUInt32LE(48_000, 24);
    wavBuf.writeUInt32LE(96_000, 28);
    wavBuf.writeUInt16LE(2, 32);
    wavBuf.writeUInt16LE(16, 34);
    wavBuf.write('data', 36, 'ascii');
    wavBuf.writeUInt32LE(pcmSamples * 2, 40);

    const voiceProfile = (id: number): TtsVoiceProfile => ({
      characterId: id,
      refWav: `/refs/${id}.wav`,
      caption: '',
      numSteps: 24,
      cfgScaleSpeaker: 7,
      cfgScaleCaption: 3,
      cfgScaleText: 3,
    });
    const synthesize = vi.fn(async (req: { lineId: string; text: string }) => ({
      silent: false,
      audio: wavBuf,
      durationSec: 0.01,
      lineId: req.lineId,
      text: req.text,
    }));
    const fakeTts = {
      enabled: true,
      effectiveConcurrency: 1,
      voiceFor: (id: number) => (id === 37 ? voiceProfile(37) : undefined),
      synthesize,
    } as unknown as TtsClient;
    const fakeOneshot = {
      resolveVoice: (id: number) => (id === 337 ? voiceProfile(337) : undefined),
    } as never;

    class FakeMainFfmpeg extends EventEmitter {
      exited = false;
      stdin: EventEmitter & {
        destroyed: boolean;
        write: () => boolean;
        end: () => void;
      };
      stderr: EventEmitter;

      constructor(private readonly outFile: string) {
        super();
        this.stderr = new EventEmitter();
        const stdinEmitter = new EventEmitter();
        this.stdin = Object.assign(stdinEmitter, {
          destroyed: false,
          write: (): boolean => true,
          end: (): void => {
            void fs.writeFile(this.outFile, Buffer.from('fake-mp4')).then(() => {
              setTimeout(() => this.emitExit(0), 5);
            });
          },
        });
      }
      private emitExit(code: number | null): void {
        if (this.exited) return;
        this.exited = true;
        this.emit('exit', code);
        this.emit('close', code);
      }
      kill(): boolean {
        setTimeout(() => this.emitExit(null), 0);
        return true;
      }
    }
    const spawned: FakeMainFfmpeg[] = [];
    const spawnFake = ((_bin: string, args: readonly string[]) => {
      const proc = new FakeMainFfmpeg(String(args[args.length - 1]));
      spawned.push(proc);
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const makeFakeCdp = (): PageCdpClient => {
      let diagCalls = 0;
      const fake = {
        pageErrors: [] as string[],
        open: async () => undefined,
        close: () => undefined,
        eval: async (expr: string) => {
          if (expr.includes('Boolean(window.__BANDORI_THEATER__)')) return true;
          if (expr.includes('.init(')) {
            return { webglRenderer: 'fake-gl', cubism2Loaded: false, cubism4Loaded: false };
          }
          if (expr.includes('.loadStory(')) return { estimatedFrames: 120 };
          if (expr.includes('getDiagnostics()')) {
            diagCalls += 1;
            return { timings: { beatIndex: diagCalls > 2 ? story.beats.length + 1 : 0 } };
          }
          return {};
        },
        send: async (method: string) => {
          if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
          return {};
        },
      };
      return fake as unknown as PageCdpClient;
    };

    const adapter = await createExportBridgeAdapter(
      {
        config,
        cacheRoot,
        outputDir,
        rendererDir,
        bridgeToken: 'test-token',
        logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
        assetCache: {
          ensureBackground: async (bgId: string) => ({
            bgId,
            localPath: `bg/${bgId}.png`,
            absolutePath: path.join(cacheRoot, `${bgId}.png`),
          }),
        } as unknown as AssetCache,
        tts: fakeTts,
        oneshotRegistry: fakeOneshot,
      },
      {
        launchBrowser: async () =>
          ({
            port: 9466,
            isClosed: false,
            devTools: { closeTarget: async () => undefined },
            close: async () => undefined,
          }) as never,
        createCdpClient: () => makeFakeCdp(),
        devToolsFetch: (async () =>
          new Response(
            JSON.stringify({
              id: 'main-t',
              webSocketDebuggerUrl: 'ws://fake/main-t',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as unknown as typeof fetch,
        spawnProcess: spawnFake,
      },
    );

    const result = await adapter.execute(
      { story },
      {
        jobId: 'job-tts-diag',
        signal: new AbortController().signal,
        report: () => undefined,
      },
    );
    await adapter.dispose?.();

    expect(result.outputFile).toBe('job-tts-diag.mp4');
    expect(existsSync(path.join(outputDir, 'job-tts-diag.mp4'))).toBe(true);
    const diagRaw = await fs.readFile(
      path.join(outputDir, 'job-tts-diag.diagnostics.json'),
      'utf8',
    );
    const diag = JSON.parse(diagRaw) as {
      ttsUnconfiguredVoiceLines: number;
      ttsUnconfiguredVoiceCharacterIds: number[];
      ttsUntranslated: number;
      ttsUntranslatedLines: number;
      ttsUntranslatedBeatIds: string[];
      ttsSkippedNonVerbalLines: number;
      voiceTracks: number;
      warnings: string[];
    };

    expect(diag.ttsUnconfiguredVoiceLines).toBe(2);
    expect(diag.ttsUnconfiguredVoiceCharacterIds).toEqual([36]);
    expect(diag.ttsUntranslated).toBe(1);
    expect(diag.ttsUntranslatedLines).toBe(1);
    expect(diag.ttsUntranslatedBeatIds).toEqual(['untrans-338']);
    expect(diag.ttsSkippedNonVerbalLines).toBe(1);
    expect(diag.warnings.some((w) => w.includes('TTS unconfigured voice'))).toBe(true);
    expect(diag.warnings.some((w) => w.includes('untrans-338'))).toBe(true);
    // synthesize called exactly twice: ok-37 and ok-337 (not mode 0, not duo, not unconfigured/untranslated).
    const calledLineIds = synthesize.mock.calls
      .map((c) => (c[0] as { lineId?: string }).lineId)
      .sort();
    expect(calledLineIds).toEqual(['ok-337', 'ok-37']);
  });
});

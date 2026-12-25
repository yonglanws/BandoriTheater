# Official GBP Story & Visual Parity Audit

**Date**: 2026-12-25  
**Repo**: `BandoriTheater` (`feat/bandori-theater`)  
**Scope**: Real official Bestdori GBP scenarios (`54` episodes, `2,886` lines, `5,604` layouts) + real Cubism 2.1 headless Chrome 159 render check of `ev235` assets (`036_casual-2023`, `341_casual-2023`, `338_casual-2023`, `bg00455.png`, `04_Nobiri.mp3`).

---

## 1. Official 54-Episode Importer Parity (`importGbpScenario`)

- **Imported cleanly**: `54 / 54` (`failed: 0`), including classic 2017 band stories, event stories (`ev003`, `ev235`, `ev346`), MyGO!!!!! (`band_mygo_001`..`041_finale`), and both `cn` and `jp` regions.
- **Stage offsets (`ev346` trio widening)**: `5,604` total layouts imported; `4` non-zero offsets verified preserved verbatim in `ev346_afterglow_2026__jp.json` (`b174`/`b182` slot `3` = `-95`, `b175`/`b183` slot `7` = `+95`).
- **Mid-line motions**: `midMotions: 0` across the 54 sampled episodes (`timingSyncValue` preserved cleanly on `MotionCue` when present).
- **Silence sentinel (`00_Muon`)**: mapped cleanly to `bgm: null` (and exported back to `"00_Muon"`).
- **Bestdori BG change (`effectType === 7`)**: `stringVal` = bundle (`bg/scenario45`), `stringValSub` = `bgId` (`bg00455`).
- **Observed JP/CN literal SE cues**: e.g. `SE_DOOR_C_OPEN` (14), `SE_FOOT_RUN` (12), `SE_WALK_NORMAL` (11), `SE_GUITAR_HIT` (8), `SE_PHONE_CALL` (3), plus literal JP names `"スマホ音(着信音)"` (2) and `"SE_HEKITENBANSOU_RANA"` (2).
- **Costume/asset resolution**: Live download verified on Bestdori CDN for `036_casual-2023` (Tomori), `341_casual-2023` (Sakiko), `338_casual-2023` (Mutsumi), `bg00455.png` (`1024×1024` PNG-8), `bg00064.png`, and `04_Nobiri.mp3` (`sound/scenario/bgm/04_nobiri` → `1,420,272` B).

---

## 2. Official Motion, Expression & Effect Distributions

### Motions (`73` unique; top entries)

| Motion | Count | Notes |
| --- | ---: | --- |
| `nf03` | 242 | Classic neutral |
| `smile01` | 223 | Warm smile |
| `surprised01` | 214 | Shock / gasp |
| `nf05` | 213 | Classic neutral |
| `nf04` | 194 | Classic neutral |
| `nf02` | 173 | Classic neutral |
| `smile02` | 126 | Bright smile |
| `smile03` | 117 | Soft smile |
| `sad01` | 109 | Downcast / worry |
| `serious01` | 103 | Stern / tense |
| `(empty)` | 100 | Keep previous pose |
| `nnf03` / `nnf02` / `nnf04` / `nnf05` / `nnf01` | 88 / 87 / 53 / 51 / 47 | Modern subdued neutral (MyGO!!!!! / Ave Mujica shift) |

- Back-to-back motion repeat rate across official lines: **6.76%** (silence beats `……` and `idle01` are exempt).

### Expressions (`20` unique; `default` dominates)

| Expression | Count | Share / Role |
| --- | ---: | --- |
| `default` | 2,515 | **89.7%** (expressions are baked into `.mtn`; never penalize `default`) |
| `sad01` | 86 | Sad brow/eye override (`calc: "mult"` on `PARAM_EYE_*_OPEN`) |
| `smile03` | 35 | Soft smile override |
| `surprised01` | 29 | Surprised eye/brow override |
| `serious01` / `serious02` / `serious03` | 22 / 16 / 6 | Stern overrides |
| `thinking03` | 20 | Thoughtful override |
| `angry01` | 16 | Angry override |
| `sigh01` | 12 | Sigh override |
| `bye01` / `shame01` / `cry01` / `kime01` | 4 / 2 / 1 / 1 | Rare explicit overrides |

### Special Effects (`specialEffectData`, all 16 types mapped)

`effectType` counts across the 54 official episodes: `8` telop (`107`), `7` BG swap (`106`), `2` black fade-out (`99`), `1` black fade-in (`86`), `16` prefab stop (`30`), `15` prefab start (`29`), `4` white fade-out (`27`), `3` white fade-in (`24`), `14` (`6`), `6` (`5`), `5` (`4`), `9` (`3`), `10` (`3`), `12` (`2`), `13` (`2`).

---

## 3. Linter Parity on 54 Real Official Episodes (Before vs After Fixes)

Initial `BandoriOfficialLinter` false positives were eliminated by:
1. Using `isKnownCharacterId()` (accepts recurring NPC IDs `200..299`) in both `lintStoryAssets` and `layout` validation (`src/host/ai/bandoriLinter.ts`).
2. Calling `resolveLintLanguage(story, options)` instead of `options.language ?? story.language`, so `__jp.json` episodes imported with IR default `'cn'` use JP line/row thresholds.
3. Raising single visual row `WARN` thresholds to `ROW_WARN_CN = 26` / `ROW_WARN_JP = 28` and narrowing `ERA_MOTION_TONE` to `TENSE_ERAS` / MyGO-Ave Mujica casts (`hasMygoCast`).
4. Counting `effectType === 8` toward `state.telopCount` in `SCENE_PACING`.
5. Honoring explicit `beat.durationSec` in `transitionGapSec()` before falling back to `GBP_EFFECT_DEFAULT_DURATION`.
6. Allowing safe single-kanji Bandori given names (`灯`, `燈`, `睦`, `薰`, `薫`, `兰`, `蘭`, `鸫`) in `characterMentionTerms()` (`src/host/ai/staged.ts`) while excluding ambiguous names (`心`, `彩`, `巴`), plus fixing `NO_BGM_REQUEST_RE` for `不要加背景音乐`.

| Severity : Rule | Before (54 eps) | After (54 eps) | Delta / Explanation |
| --- | ---: | ---: | --- |
| `ERROR:VALID_ASSETS` | 235 | **0** | −100% (NPC band `200..299` recognized) |
| `WARN:LINE_LEN_CN` | 231 | **56** | −75.8% (JP episodes moved to `LINE_LEN_JP`: 71) |
| `ERROR:LINE_LEN_CN` | 22 | **5** | −77.3% (JP episodes moved to `LINE_LEN_JP`: 4) |
| `WARN:LINE_BREAK_MAX` | 632 | **71** | −88.8% (26 CN / 28 JP row cap matches GBP) |
| `WARN:ERA_MOTION_TONE` | 38 | **2** | −94.7% (2 genuine MyGO episodes < 20%, e.g. `band_mygo_020__cn.json` 16%) |
| `WARN:SCENE_PACING` | 92 | **47** | −48.9% (`effectType === 8` counted as telop; remaining are real 0-BGM-change classic eps) |
| `WARN:MOTION_CONSEC_DEDUP` | 143 | **143** | Matches real 6.76% back-to-back motion rate |
| `ERROR:NO_ZERO_GAP_ACTION` | 127 | **127** | Intentional strictness for AI scripts; official GBP sometimes relies on inline `progressType: 1` blocking without an explicit `wait` |
| `WARN:DUO_SENTINEL` | 19 | **19** | Official duo `900000` lines missing dual motion entries |
| `ERROR:DUO_SENTINEL` | 6 | **6** | Legacy 2017 episodes (e.g. `ev003_hhw_thief__cn.json @b149`) not using `900000` |
| `WARN:VOICE_HONORIFICS` | 1 | **1** | `band_afterglow_001__jp.json @b016`: Tomoe/Moca calling `ひまり` instead of `ひーちゃん` |
| `INFO:EXPR_DEFAULTS_OK` | 54 | **54** | Confirms `default` expression dominance |
| `INFO:BANDORI_RHYTHM` | 10 | **10** | Long episodes lacking `closeWindow` |
| **Totals** | **390 E / 1,156 W / 64 I** | **142 E / 461 W / 64 I** | **−63.6% errors, −60.1% warnings** |

---

## 4. Real Headless Chrome 159 Visual Verification (`ev235` assets)

Rendered with real Cubism 2.1 SDK (`cache/sdk/live2d.min.js`), real SIL OFL font (`JiangChengYuanTi_500W.ttf`), real Bestdori backgrounds (`bg00455.png` `1024×1024` un-squeezed to `1920×1080`), and real Bestdori Live2D bundles (`036_casual-2023`, `341_casual-2023`, `338_casual-2023`). Zero page exceptions, zero asset 404s (only `/favicon.ico`).

Captured frames & sample clip (kept in conversation scratch, never committed):
1. `01_title_card.png` (`beat=0`, `beatFrame=46`): centered dark radial card, MyGO pink bar, crisp `JiangChengYuanTi_500W` title/subtitle.
2. `02_telop.png` (`beat=1`, `beatFrame=46`): flush-left white-bordered Bandori location ribbon (`咖啡店 · 雨天`) after removing the mismatched `border-left` slab.
3. `03_duo_sakiko_mutsumi.png` (`beat=4`, `beatFrame=23`): Sakiko speaking mid-typewriter with open mouth (`beforeModelUpdate` lip-sync), `serious01` glare, Mutsumi blinking and cleanly darkened via `ColorMatrixFilter` (zero alpha ghosting).
4. `04_trio_monologue_tomori.png` (`beat=9`, `beatFrame=71`): `ev346` trio `-95/0/+95` formation, Tomori center with `sad01` droopy eyes/brows, italic `(……要解散了吗？ 明明才刚刚……)` monologue, bouncing shooting-star cursor, Sakiko & Mutsumi dimmed cleanly.
5. `05_focus_zoom_emotion.png` (`beat=13`, `beatFrame=26`): smooth `1.25×` camera zoom on Tomori, `surprised01` hand-on-chest pose + wide eyes + open mouth mid-typewriter, flanking actors dimmed.
6. `06_choice_pills.png` (`beat=16`, `beatFrame=61`): wide tilted `-1deg` double-pill ribbons (`挽留祥子` highlighted with white ring + `沉默不语`) with halftone dots inside the white inner pill.
7. `ev235-showcase.mp4` (`628,213` B, `libx264 crf=30 yuv420p bt709`, `471.56 kb/s`).

Fixes verified during visual inspection:
- Replaced ineffective `model.tint` with cached PixiJS `ColorMatrixFilter` brightness multiplication for Cubism 2.1 listeners (`src/renderer/live2d/live2dRuntime.ts`).
- Moved Cubism 2.1 blink/mouth/breath driving into `internalModel.on('beforeModelUpdate', ...)` so lip-sync applies *after* motion/expression evaluation and blinking only overrides eyes when `blink.isBlinking` (preserving `sad01`'s `0.46` eye multiplier).
- Fixed `.bt-telop` mismatched `border-left` slab and `.bt-choices` / `.bt-choice` narrow flex collapse (`width: 100%` container, `62%` / `min-width: 720px` outer pill) in `src/renderer/theme/bandoriTheme.css`.

---

## 5. Remaining Gaps vs Official GBP Game

| Priority | Gap | Evidence / Impact |
| --- | --- | --- |
| **P0** | `src/host/export/adapter.ts` missing | `src/host/main.ts:126` cannot dynamically load `createExportBridgeAdapter`; `POST /api/v1/export` returns `503 missing_sdk`. |
| **P1** | Headless BGM / SE / TTS audio muxing | `AssetCache.ensureBgm` (`04_Nobiri.mp3` verified live), `rustExporter.mixWav`, and `TtsPipeline` exist, but are not yet wired into an end-to-end MP4 mux pass. |
| **P1** | `layoutType === 1` (`move`) snap vs slide | `src/renderer/player.ts` updates actor `slot`/`offsetX` instantaneously instead of interpolating across `moveSpeedType`. |
| **P1** | Mid-episode costume swaps | `gbpImporter.ts` deduplicates `appearCharacters` by `characterId`, so only the first costume per character is preloaded. |
| **P2** | `NO_ZERO_GAP_ACTION` official delta | 127 flags across 54 official eps where GBP uses inline `progressType: 1` blocking without an explicit `wait` snippet. Keep strict for AI generation; optionally add a `--profile=gbp-import` flag if linting imported official scripts. |
| **P2** | `pixi-live2d-display` `resolveURL` warning | 1 benign stack-trace warning on `../036_general/...` parent-dir references in `cubism2.es`. |
| **P2** | Real TTS voice timing & RMS envelope | Visual check currently uses deterministic `pseudoLipSyncRms` while typewriter runs; real voice synthesis needs an active GPT-SoVITS / Irodori endpoint. |

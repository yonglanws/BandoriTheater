# 05 — BanG Dream! / GBP Official Story Schema, Directing Grammar, Voice Bible & AI Harness Design

> **Scope & Ground Truth**: Every schema field, enum frequency, directing metric, NPC character ID, and verbatim snippet in this report comes from **live-fetched official *BanG Dream! Girls Band Party!* (GBP) ripped Unity MonoBehaviour scenario `.asset` JSON files** downloaded from Bestdori (`https://bestdori.com/assets/{cn|jp}/scenario/...`) and official character/band metadata endpoints (`/api/bands/main.1.json`, `/api/bands/all.1.json`, `/api/characters/1..40.json`, `/api/events/all.5.json`, `/api/misc/bandstories.5.json`, `/api/misc/mainstories.5.json`, `/api/explorer/{jp|cn}/assets/_info.json`) on 2026-12-25.  
> **Scratch corpus location** (outside repository): `C:\Users\21557\.gemini\antigravity\brain\932bdf0b-5f9c-4cfc-8b3c-f34f3b0f7442\scratch\research\stories\`  
> **Analyzed corpus**: **26 unique official episodes** (22 CN+JP localized pairs + 4 latest 2026 JP-only episodes = **48 unique scenario JSON files**, **1,510 JP talk lines**, **1,265 CN talk lines**), spanning **all 8 playable bands**, **3 eras** (2017 Classic, Season 3 / MyGO!!!!!, 2026 JP), **Main / Band / Event stories**, plus 3 auxiliary samples (`afterlivetalk`, `birthdaystory`, `actionset` stub), 1 `Scenarioareasample` template, and 1 deduplicated byte-identical alias (`event235-01` === `Scenarioband8-001.asset`).

---

## 1. Corpus Summary & Bestdori Asset Discovery

### 1.1 Official Bestdori Story Endpoints & URL Traps

| Resource | Live Endpoint | Key Finding (2026-12) |
|---|---|---|
| Playable bands | `https://bestdori.com/api/bands/main.1.json` | Exactly **8** playable bands: `1` Poppin'Party, `2` Afterglow, `3` Hello, Happy World!, `4` Pastel＊Palettes, `5` Roselia, `18` RAISE A SUILEN, `21` Morfonica, `45` MyGO!!!!! |
| All bands (incl. songs/collabs) | `https://bestdori.com/api/bands/all.1.json` | 117 entries. **`46` = Ave Mujica** exists for songs/tie-ins, **not** as a playable GBP band (`45` and `46` return 404 on `/api/bands/{id}.json`). |
| Playable characters | `https://bestdori.com/api/characters/main.3.json` | Exactly **40** main characters (`1..40`), including MyGO!!!!! (`36..40`). |
| All characters (incl. NPCs) | `https://bestdori.com/api/characters/all.2.json` | 268 entries. **Note**: Ave Mujica voiced NPC IDs `337` (初華), `338` (睦), `341` (祥子) appear inside scenario JSONs but are **absent** from `all.2.json`. |
| Full character profiles | `https://bestdori.com/api/characters/{1..40}.json` | Official Season 3 school, year, class, part, height, birthday, color, seasonal Live2D bundles, foods, hobby, intro in `[jp, en, tw, cn, kr]` (`cv` is `null` in API). |
| Events | `https://bestdori.com/api/events/all.5.json` (`.6.json` also live) | 353 entries (`1..352`, plus TW-exclusive `5001`). Event details at `/api/events/{id}.json`. |
| Band stories | `https://bestdori.com/api/misc/bandstories.5.json` | 26 chapters (`26` = MyGO!!!!! Ch.1 `"It's MyGO!!!!!"`, 41 episodes `band8-001`..`band8-041`). |
| Main stories | `https://bestdori.com/api/misc/mainstories.5.json` | 73 episodes (`main001`..`main073`). |
| Explorer index | `https://bestdori.com/api/explorer/{jp\|cn}/assets/_info.json` | Exact directory tree under `info["scenario"]`: `actionset`, `afterlivetalk`, `area_opening_story`, `backstagestory`, `band` (`001`..`005`,`018`,`021`,`045`), `birthdaystory`, `digeststory`, `effects` (**468 JP / 466 CN**), `eventstory` (**340 JP / 323 CN**), `loginstory`, `main` (76 files), `precedingstory`. |

**Verified Asset URL Patterns** (no zero-padding on `event{id}`, 3-digit zero-padded on `band/{bandId}`):
- Main story: `https://bestdori.com/assets/{region}/scenario/main_rip/Scenariomain001.asset`
- Band story: `https://bestdori.com/assets/{region}/scenario/band/045_rip/Scenarioband8-001.asset` (internal band numbers: `1`=PoPiPa, `2`=Afterglow, `3`=HHW, `4`=PasuPare, `5`=Roselia, `6`=Morfonica/`021`, `7`=RAS/`018`, `8`=MyGO!!!!!/`045`)
- Event story: `https://bestdori.com/assets/{region}/scenario/eventstory/event307_rip/Scenarioevent307-02.asset`
  - **Alias note**: `event235` (`mygo_1st`, 41 episodes) serves the exact same `Scenarioband8-001.asset`..`041.asset` bytes as `band/045` (verified `band_mygo_001__jp.json == ev235_mygo_1st_ep1__jp.json` -> `True`, 63,052 B JP / 62,498 B CN). Voice IDs inside `Scenarioband8-001.asset` still carry prefix `event235-01-xxx`.
  - **Band 001..005 trap**: First file in `/api/explorer/jp/assets/scenario/band/001.json`..`005.json` is `Scenarioareasample.asset` (4,198 B, 4-line test template). Always filter out `Scenarioareasample`.
  - **SPA 200 trap**: Non-existent `/assets/...` URLs return **HTTP 200** with `14,451` bytes of `<!DOCTYPE html>` (Bestdori SPA fallback). Ingestion MUST verify `Content-Type` / leading `{` before parsing JSON.
- **External / Ave Mujica check**: Bestdori has **complete MyGO!!!!! official CN+JP story text** (41-ep Band Story 1 + events `250`, `286`, `307`, plus `273`). Ave Mujica has **no playable band/event stories** on Bestdori as of 2026-12, though `scenario/effects` already contains `mujica_lyrics_haruhikage` (alongside `lyrics_haruhikage`, `lyrics_mayoiboshinouta`, `lyrics_utakotoba`) and Sakiko/Mutsumi/Uika appear as voiced Live2D NPCs (`341`, `338`, `337`). For MyGO!!!!!/Ave Mujica fan/VN presentation assets & scripts, see sibling report `03-webgal-mygo-analysis.md` (`boomwwww/webgal-mygo`); for Python Bestdori tooling, public repos include `WindowsSov8forUs/bestdori-api` and `ci-ke/BangDream-story`.

### 1.2 Downloaded Corpus Coverage (26 Unique Episodes)

| Tag | Era | Regions | Band / Focus | Source Asset |
|---|---|---|---|---|
| `main001_popipa_s1` | classic | CN+JP | Main S1 Ep.1 (Marina/PoPiPa) | `scenario/main_rip/Scenariomain001.asset` |
| `main073_s3_latest` | modern_s3_mygo | CN+JP | Main S3 Ep.22 (`CiRCLING`) | `scenario/main_rip/Scenariomain073.asset` |
| `band_popipa_001` | classic | CN+JP | Poppin'Party BS1-01 | `scenario/band/001_rip/Scenarioband1-001.asset` |
| `band_afterglow_001` | classic | CN+JP | Afterglow BS1-01 | `scenario/band/002_rip/Scenarioband2-001.asset` |
| `band_hhw_001` | classic | CN+JP | HHW BS1-01 | `scenario/band/003_rip/Scenarioband3-001.asset` |
| `band_pasupare_001` | classic | CN+JP | Pastel＊Palettes BS1-01 | `scenario/band/004_rip/Scenarioband4-001.asset` |
| `band_roselia_001` | classic | CN+JP | Roselia BS1-01 | `scenario/band/005_rip/Scenarioband5-001.asset` |
| `band_morfonica_001` | modern_s3_mygo | CN+JP | Morfonica BS1-01 | `scenario/band/021_rip/Scenarioband6-001.asset` |
| `band_ras_001` | modern_s3_mygo | CN+JP | RAISE A SUILEN BS1-01 | `scenario/band/018_rip/Scenarioband7-001.asset` |
| `band_mygo_001` | modern_s3_mygo | CN+JP | MyGO!!!!! BS1-01 (CRYCHIC breakup) | `scenario/band/045_rip/Scenarioband8-001.asset` |
| `band_mygo_010` | modern_s3_mygo | CN+JP | MyGO!!!!! BS1-10 (Sakiko/Mutsumi/Soyo) | `scenario/band/045_rip/Scenarioband8-010.asset` |
| `band_mygo_020` | modern_s3_mygo | CN+JP | MyGO!!!!! BS1-20 (Rana joins) | `scenario/band/045_rip/Scenarioband8-020.asset` |
| `band_mygo_041_finale` | modern_s3_mygo | CN+JP | MyGO!!!!! BS1-41 (Live finale + lyrics) | `scenario/band/045_rip/Scenarioband8-041.asset` |
| `ev001_popipa_sakura` | classic | CN+JP | Ev.1 PoPiPa `sakura` ep.1 | `scenario/eventstory/event1_rip/Scenarioevent01-01.asset` |
| `ev002_roselia_father` | classic | CN+JP | Ev.2 Roselia `father` ep.2 | `scenario/eventstory/event2_rip/Scenarioevent02-02.asset` |
| `ev003_hhw_thief` | classic | CN+JP | Ev.3 HHW `thief` ep.1 | `scenario/eventstory/event3_rip/Scenarioevent03-01.asset` |
| `ev004_afterglow` | classic | CN+JP | Ev.4 `glitter` (Rimi/Glitter*Green) ep.2 | `scenario/eventstory/event4_rip/Scenarioevent04-02.asset` |
| `ev006_pasupare` | classic | CN+JP | Ev.6 `evening` ep.2 | `scenario/eventstory/event6_rip/Scenarioevent06-02.asset` |
| `ev008_pasupare_future` | classic | CN+JP | Ev.8 PasuPare `future` ep.1 | `scenario/eventstory/event8_rip/Scenarioevent08-01.asset` |
| `ev250_mygo_rain_ep2` | modern_s3_mygo | CN+JP | Ev.250 MyGO `mygo_amayadori` ep.2 | `scenario/eventstory/event250_rip/Scenarioevent250-02.asset` |
| `ev286_mygo_movie_ep1` | modern_s3_mygo | CN+JP | Ev.286 MyGO `mygo_movie` ep.1 | `scenario/eventstory/event286_rip/Scenarioevent286-01.asset` |
| `ev307_mygo_fork_ep2` | modern_s3_mygo | CN+JP | Ev.307 MyGO `wakaremiti_mygo` ep.2 (Uika/Sakiko!) | `scenario/eventstory/event307_rip/Scenarioevent307-02.asset` |
| `ev345_morfonica_2026` | 2026_jp | JP | Ev.345 Morfonica ep.2 (2026) | `scenario/eventstory/event345_rip/Scenarioevent345-02.asset` |
| `ev346_afterglow_2026` | 2026_jp | JP | Ev.346 Afterglow ep.2 (3-char formation!) | `scenario/eventstory/event346_rip/Scenarioevent346-02.asset` |
| `ev348_ras_2026` | 2026_jp | JP | Ev.348 RAS ep.2 (heavy flashback FX) | `scenario/eventstory/event348_rip/Scenarioevent348-02.asset` |
| `ev352_latest_2026` | 2026_jp | JP | Ev.352 `stars_in_my_heart` ep.1 (latest!) | `scenario/eventstory/event352_rip/Scenarioevent352-01.asset` |

*Auxiliary samples inspected*: `extra_actionset__jp.json` (`ScenarioafterLive201.asset`, stub inside `actionset/group0`), `extra_afterlivetalk__jp.json` (`ScenarioafterLive001.asset`, 2 talks), `extra_birthdaystory__jp.json` (`Scenario1.asset`, 4 talks), `sample_band_popipa_001__jp.json` (`Scenarioareasample.asset`, 4 talks).

---

## 2. Complete Official GBP Scenario JSON Schema

> **Critical Correction vs. Secondary Web Docs**: Many third-party blog/LLM summaries claim GBP scenario JSONs contain top-level `protocolVersion`, `firstBgmVolume`, `effectData`, and `cameraData`. **None of those keys exist in real Bestdori ripped `.asset` JSON files** — across the entire span from 2017 (`main001`) through late 2026 (`ev352`), **all 26 unique episodes share the exact same 19-key Unity MonoBehaviour `Base` object** with zero added top-level fields.

### 2.1 Root Wrapper & Top-Level `Base` Fields (All 19 Verified Keys)

```json
{
  "Base": {
    "m_GameObject": { "m_FileID": 0, "m_PathID": "0000000000000000" },
    "m_Enabled": 1,
    "m_Script": { "m_FileID": 0, "m_PathID": "6adbc306fd0be204" },
    "m_Name": "Scenarioband8-010",
    "scenarioSceneId": "band8-010",
    "storyType": 0,
    "appearCharacters": [
      { "characterId": 338, "costumeType": "338_casual-2023" },
      { "characterId": 36,  "costumeType": "036_casual-2023" },
      { "characterId": 39,  "costumeType": "039_casual-2023" }
    ],
    "firstLayout": [],
    "firstBgm": "04_Nobiri",
    "firstBackground": "bg00053",
    "firstBackgroundBundleName": "bg/scenario5",
    "snippets": [],
    "talkData": [],
    "selectableData": [],
    "layoutData": [],
    "specialEffectData": [],
    "soundData": [],
    "needBundleNames": [],
    "includeSoundDataBundleNames": []
  }
}
```
*Source: `band_mygo_010__cn.json` (`Base` keys verified identical across all 26 unique episodes).*

| Field | Type | Description / Observed Values |
|---|---|---|
| `m_GameObject`, `m_Enabled`, `m_Script`, `m_Name` | Unity header | Standard serialized `MonoBehaviour` metadata (`m_Name` = `"Scenario" + scenarioSceneId`). |
| `scenarioSceneId` | `string` | Unique scenario ID, e.g. `"main001"`, `"band8-010"`, `"event352-01"`. |
| `storyType` | `int` | `0` across all 26 main/band/event episodes and all 3 auxiliary samples. |
| `appearCharacters` | `Array<{characterId, costumeType}>` | Preload manifest of every Live2D actor & costume used in the episode. Classic uses `"001_casual"`, `"023_school_winter"`; Season 3 / MyGO appends **`-2023`** (`"036_casual-2023"`, `"341_school_winter-2023"`); stage outfits use `"036_live_default"`. |
| `firstLayout` | `Array<LayoutItem>` | **Empty `[]` in 26/26 unique episodes** (and in `Scenarioareasample`). Actors are placed via `snippets` (`actionType: 2`). |
| `firstBgm` | `string` | Initial BGM track name (e.g. `"03_Normal"`, `"04_Nobiri"`, `"00_Muon"` for silence, or `""` in afterlive talks). |
| `firstBackground` | `string` | Initial background sprite ID (e.g. `"bg00034"`, `"bg00053"`, `"bg00001"`). |
| `firstBackgroundBundleName` | `string` | Unity bundle folder for `firstBackground` (e.g. `"bg/scenario_tutorial"`, `"bg/scenario0"`, `"bg/scenario5"`, `"bg/scenario101"`). Empty in `extra_actionset__jp.json`. |
| `snippets` | `Array<Snippet>` | **Master execution timeline.** All playback order, parallelism, and waits are driven here. |
| `talkData` | `Array<TalkItem>` | Dialogue / monologue / narration lines (indexed by `snippets[i].referenceIndex` when `actionType == 1`). |
| `selectableData` | `Array<object>` | Branching choices (empty `[]` in all 26 episodes; see legacy quirk in §2.2). |
| `layoutData` | `Array<LayoutItem>` | Stage enter/exit/move (`actionType == 2`) AND async mid-line motion changes (`actionType == 4`). |
| `specialEffectData` | `Array<SpecialEffectItem>` | Fades, shakes, BG swaps, telops, flashback frames, and `scenario/effects/*` prefabs (`actionType == 6`). |
| `soundData` | `Array<SoundItem>` | BGM changes/fades & SE triggers (`actionType == 7`). |
| `needBundleNames`, `includeSoundDataBundleNames` | `string[]` | Dependency hints (empty `[]` in sampled files). |

### 2.2 `snippets` — The Master Execution Timeline (4,955 Total Items)

```json
[
  { "actionType": 6, "progressType": 1, "referenceIndex": 0, "delay": 0, "isWaitForSkipMode": 0 },
  { "actionType": 2, "progressType": 1, "referenceIndex": 0, "delay": 0, "isWaitForSkipMode": 0 },
  { "actionType": 2, "progressType": 0, "referenceIndex": 1, "delay": 0, "isWaitForSkipMode": 0 },
  { "actionType": 4, "progressType": 0, "referenceIndex": 2, "delay": 0, "isWaitForSkipMode": 0 },
  { "actionType": 0, "progressType": 1, "referenceIndex": 0, "delay": 2.5, "isWaitForSkipMode": 0 }
]
```
*Source: `band_mygo_010__cn.json` `Base.snippets[0..5]` (trimmed to 5 entries).*

| `actionType` | Target Array | Corpus Count | `progressType` (`0`=async / `1`=wait) | Verified Semantics |
|---:|---|---:|---|---|
| `0` | *(none — wait)* | 117 | `{1: 117}` (100% blocking) | Pure beat pause of `delay` seconds (e.g., `0.2`s, `0.3`s, `2.0`s, `3.5`s, `6.0`s). |
| `1` | `talkData[ref]` | 1,510 | `{1: 1510}` (100% blocking) | Show dialogue line (advances on user tap / voice end in Auto). |
| `2` | `layoutData[ref]` | 2,030 | `{1: 1456, 0: 574}` | Stage choreography: **100%** of refs are `layout.type ∈ {1, 2, 3}` (Move / Appear / Hide). |
| `3` | `selectableData[ref]` | 1 | `{1: 1}` | Choice prompt. **Legacy quirk**: `main001_popipa_s1__jp.json` `snippets[110]` emits `actionType: 3, referenceIndex: 0` while `selectableData` is `[]` — parsers must bounds-check! |
| `4` | `layoutData[ref]` | 904 | `{0: 833, 1: 71}` | **Motion/expression swap**: **100%** of refs are `layout.type == 0`! 92.2% are `progressType: 0` (async) with `delay` (e.g., `1.8s`, `4.8s`) to switch pose mid-voiceover! |
| `6` | `specialEffectData[ref]` | 283 | `{1: 273, 0: 10}` | Trigger visual effect, fade, BG swap, telop, or prefab effect. |
| `7` | `soundData[ref]` | 110 | `{1: 92, 0: 18}` | Trigger BGM swap/fadeout or SE playback. |

- **`isWaitForSkipMode`**: `0` in **4,955 / 4,955 (100%)** snippets.
- **`delay > 0`**: **908 / 4,955 (18.3%)** snippets (`p50 = 3.00s`, `p90 = 6.50s`, `max = 15.30s`), concentrated overwhelmingly in `actionType: 4` (mid-line motion swaps) and `actionType: 0` (scene pauses).
- **`actionType: 5`**: Absent across all 26 episodes (reserved/unused in GBP).

### 2.3 `talkData` — Dialogue, Lip-Sync, Motions & Voices (1,510 JP / 1,265 CN)

All **16 keys** verified across the corpus:
```json
{
  "talkCharacters": [{ "characterId": 341 }],
  "windowDisplayName": "祥子",
  "body": "那么，灯同学。\n我来给你介绍大家",
  "tention": 0,
  "lipSyncMode": 1,
  "motionChangeFactor": 1,
  "motions": [
    { "characterId": 341, "motionName": "nnf05", "expressionName": "default", "timingSyncValue": 0 }
  ],
  "voices": [
    { "characterId": 341, "voiceId": "event235-10-001", "volume": 1 }
  ],
  "speed": 0,
  "fontSize": 0,
  "whenFinishCloseWindow": 0,
  "requirePlayEffect": 0,
  "effectReferenceIdx": 0,
  "requirePlaySound": 0,
  "soundReferenceIdx": 0,
  "whenStartHideWindow": 0
}
```
*Source: `band_mygo_010__cn.json` `Base.talkData[0]`.*

| Field | Observed Values (1,510 JP) | Semantics & Edge Cases |
|---|---|---|
| `talkCharacters` | Always 0 or 1 object (`multi-speaker = 0%`) | **`characterId: 900000`** = sentinel for **duo joint reactions** (`"睦・立希"`, `"そよ・愛音"`, `"巴・ひまり"`, 7 instances). **`characterId: 0`** = unnamed NPC (`"担任"`) OR **3–4 person chorus** (`"燈・愛音・そよ"`, `"沙綾、りみ、たえ"`, `"有咲・りみ・沙綾"`, 8 instances). |
| `windowDisplayName` | Localized string | Supports `"？？？"` before reveal (`band_hhw_001`, `band_morfonica_001`), duo `"A・B"`, chorus `"A・B・C"` / `"一同"`. |
| `body` | UTF-8 string with `\n` | Full-width JP punctuation (`……`, `！？`, `――`, `\u3000` ideographic space). Inner monologues wrapped in `（……）`. |
| `lipSyncMode` | `0`: 81 (5.4%), `1`: 1,402 (92.8%), `2`: 27 (1.8%) | `0` = no voice / narration; `1` = normal spoken lip-sync; **`2` = internal monologue** (voice plays inside `（……）` with **no lip movement**!). |
| `motions` | `Array<{characterId, motionName, expressionName, timingSyncValue}>` | **42 / 1,510 (2.78%)** talks trigger **simultaneous motions on 2+ characters** (speaker + listener reaction, e.g., `band_roselia_001`, `band_mygo_041_finale`). `timingSyncValue` is `0` in our samples. |
| `voices` | `Array<{characterId, voiceId, volume}>` | Empty `[]` on 81 lines (5.36%, exact match to `lipSyncMode: 0`!). Quirk: `band_ras_001[2]` has `voices[0].characterId: 0` even for Rokka! |
| `whenFinishCloseWindow` | `0`: 1,416, `1`: **94 (6.2%)** | Closes dialogue box after line (`avg 3.62 / episode`, `max 8`) — used for dramatic beats, scene cuts, and breathing room! |
| `whenStartHideWindow` | `0` (100%) | Unused in sampled corpus. |
| `tention`, `speed`, `fontSize` | `0` (100%) | Unused defaults in sampled corpus (retained for engine compatibility). |
| `motionChangeFactor` | `1` (100%) | Constant `1` across all 1,510 lines. |
| `requirePlayEffect`, `requirePlaySound` | `requirePlayEffect=0` (100%); `requirePlaySound=1` (**1 instance**: `band_mygo_020[21]`) | Rare inline sound cue paired with `soundReferenceIdx` (`SE_TURN_PAGE` on Soyo's `"…………"`). Prefer `snippets` `actionType: 7`. |

### 2.4 `layoutData` — Stage Slots, Moves, Costumes & Mid-Line Poses (2,934 Total Items)

All **11 keys**:
```json
{
  "type": 2,
  "sideFrom": 3,
  "sideFromOffsetX": -95,
  "sideTo": 3,
  "sideToOffsetX": -95,
  "depthType": 0,
  "characterId": 6,
  "costumeType": "",
  "motionName": "",
  "expressionName": "default",
  "moveSpeedType": 0
}
```
*Source: `ev346_afterglow_2026__jp.json` `Base.layoutData[114]` (3-character finale formation).*

- **`layout.type` (2,934 items)**:
  - `0` (**904**): Motion/expression change on already-visible actor (`actionType: 4` only; `sideFrom`/`sideTo` default to `3` regardless of actual slot!).
  - `1` (**16**): Slide/Move entry from offscreen (`sideFrom: 0` → `sideTo: 3/4/7`, optional `moveSpeedType: 1|2`, `depthType: 1`).
  - `2` (**1,088**): Appear / Enter (fade/snap in at slot `3`, `4`, or `7`).
  - `3` (**926**): Hide / Exit (fade/snap out from slot `3`, `4`, or `7`, occasionally sliding toward `2` or `6`).
- **Stage Slot Enum (`sideFrom` / `sideTo`) — Empirical Distribution Across All 2,934 Items**:
  - `0` (LeftOutside / offscreen origin): `type=1` moves only (`16` entries: `0→7` ×9, `0→3` ×5, `0→4` ×2).
  - `2` (Left edge exit): `type=3` ×1 (`3→2`).
  - **`3` (Left slot)**: `type=2` ×315, `type=3` ×304 (plus `type=0` dummy `3,3` ×904).
  - **`4` (Center slot)**: `type=2` ×460, `type=3` ×318.
  - `6` (Right edge transition): `type=3` ×3 (`7→6` ×2, `3→6` ×1), `type=2` ×1 (`6→7`).
  - **`7` (Right slot)**: `type=2` ×312, `type=3` ×300.
  - *(Slots `1`, `5`, `8` were never used in any of the 26 episodes!)*
- **`sideFromOffsetX` / `sideToOffsetX`**: Zero in **2,930 / 2,934 (99.86%)** items! The sole **4 nonzero items** appear in `ev346_afterglow_2026__jp.json`, widening slots `3` (`-95px`) and `7` (`+95px`) to fit a **3-character formation** `{Ran: (3,-95), Moca: (4,0), Tsugumi: (7,+95)}` for `"一同: Thank you so much！"`.
- **`moveSpeedType`**: `{0: 2931, 1: 1, 2: 2}` (`1` in `ev346` slow walk, `2` in `band_roselia_001` & `ev307` hurried entry).
- **`depthType`**: `{0: 2932, 1: 2}` (foreground/background Z-depth override used in `band_mygo_020` & `ev346`).
- **Season 3 Costume Convention**: Classic uses `{cid:03d}_casual` / `_school_winter` / `_school_summer`; Season 3 & MyGO/Ave NPCs append **`-2023`** (e.g., `036_casual-2023`, `337_casual-2023`, `338_casual-2023`, `341_school_winter-2023`); live outfits omit `-2023` (`036_live_default`). Note: re-appearing an already-loaded character omits `costumeType: ""`!

### 2.5 `specialEffectData` — Transitions, Telops, Flashes & Prefab Effects (283 Total Items)

All **5 keys**: `effectType`, `stringVal`, `stringValSub`, `duration`, `animationTriggerName`.

| `effectType` | Count | Observed Semantics (verified by snippet context) | Verbatim Sample |
|---:|---:|---|---|
| `1` | 43 | **BlackIn** (fade in from black, default `0.5s`, MyGO uses `1.5s`) | `{"effectType":1,"stringVal":"","stringValSub":"","duration":0.5,"animationTriggerName":""}` |
| `2` | 49 | **BlackOut** (fade out to black, default `0.5s`, MyGO uses `1.5s`) | `{"effectType":2,"stringVal":"","stringValSub":"","duration":0.5,"animationTriggerName":""}` |
| `3` | 15 | **WhiteIn** (fade in from white, `0.5–1.0s`) | `band_mygo_041_finale`: `duration: 1` after BG swap |
| `4` | 17 | **WhiteOut** (fade out to white, `1.0–1.5s`) | `band_mygo_041_finale`: `duration: 1.5` during montage |
| `5` | 2 | **ShakeScreen** (`0.5s`, collision/impact bump) | `band_hhw_001`: right after bumping into passerby |
| `6` | 4 | **ShakeWindow** (`0.5s`, shock reaction shake) | `band_ras_001`: right after Rokka shouts `"……げっ！"` |
| `7` | 56 | **ChangeBackground** (`stringVal`=bundle, `stringValSub`=bgId) | `{"effectType":7,"stringVal":"bg/scenario1","stringValSub":"bg00014","duration":0}` |
| `8` | 55 | **Telop** (location/time banner; localized in CN!) | JP `"羽沢珈琲店"` / CN `"羽泽咖啡店"` (`band_mygo_010`) |
| `9` | 3 | **Flashback / Reminiscence In** (paired with `reminiscence_frame02`) | `ev348_ras_2026`: before BG swap into flashback |
| `10` | 3 | **Flashback / Reminiscence Out** (closes `reminiscence_frame02`) | `ev348_ras_2026`: before BG swap back to present + WhiteIn |
| `12` | 1 | *(Context observed)* **Transition/clear cue** after `BlackOut` + 2s wait before live-stage `BlackIn` | `band_mygo_041_finale` `sn[27]` (exact Unity enum name unverified) |
| `13` | 1 | *(Context observed)* **Transition/reset cue** after `BlackOut` + char exit before BG swap | `ev307_mygo_fork_ep2` `sn[144]` (exact Unity enum name unverified) |
| `14` | 3 | *(Context observed)* **Async (`pt=0`) scene overlay/dimmer reset** right at scene open or after BG swap | `band_mygo_010` `sn[195]`, `band_mygo_041_finale` `sn[0],[212]` |
| `15` | 16 | **Start Effect Prefab** (`stringVal`=name, `stringValSub`=`scenario/effects/{name}`, optional `animationTriggerName`) | `{"effectType":15,"stringVal":"lyrics_mayoiboshinouta","stringValSub":"scenario/effects/lyrics_mayoiboshinouta","duration":0,"animationTriggerName":"anim_start"}` |
| `16` | 15 | **Stop/Exit Effect Prefab** (same asset fields as `15`) | `band_morfonica_001`: closes `"butterfly_cross"` |

*(Effect types `11` and `>16` did not appear in our 26 episodes.)*  
**`scenario/effects` Catalog Highlights (468 JP assets in Bestdori Explorer)**:
- **139 `bgchange_*`** animated scenery wipes/crossfades (e.g., `bgchange_rooftop`, `bgchange_haneoka_courtyard`, `bgchange_ring_exterior_evening`, `bgchange_downtown_rain`, `bgchange_station_front_rain`, `bgchange_black`, `bgchange_white`).
- **4 `lyrics_*`** animated lyric overlays: `lyrics_haruhikage`, `lyrics_mayoiboshinouta`, `lyrics_utakotoba`, **`mujica_lyrics_haruhikage`**.
- **2 `reminiscence_frame*`** flashback frames (`01`, `02`), **`snow01`/`snow02`**, **`whiteout_flash`**, **`digest_telop`**, plus rain-blurred room effects (`bgblur_soyo_living_room_rain`, etc.).

### 2.6 `soundData` — BGM Crossfades, Silence & SE (110 Total Items)

All **6 keys**: `playMode`, `bgm`, `se`, `volume`, `seBundleName`, `duration`.
```json
{ "playMode": 0, "bgm": "00_Muon", "se": "", "volume": 1, "seBundleName": "", "duration": 3 }
{ "playMode": 0, "bgm": "", "se": "SE_TURN_PAGE", "volume": 1, "seBundleName": "event59", "duration": 0 }
```
*Source: `band_mygo_010__cn.json` `Base.soundData[0..1]`.*

- **Silence sentinel**: **`"00_Muon"`** (25 occurrences — the **#1 most frequent BGM command**!) fades out the current BGM over `duration` seconds (`2–3s`) for dramatic tension or before a scene cut.
- **Top BGM cues**: `00_Muon` (25), `03_Normal` (18), `04_Nobiri` (9), `08_Sad` (4), `29_Normal_2` (4), `05_Sirious` (2 — *sic*, official misspelling!), `21_Enjoy` (2), `07_Comedy`, `road`, `57_Normal_3`, `23_BeforeLive`, `mygo_04_vocal`, `62_sense`, `poppin_17`, `poppin_26_scenario`, `roselia_03`, `10_Kandou`, `12_Odekake`, `58_Sad_2`.
- **Top SE cues**: `SE_WALK_NORMAL` (9), `SE_FOOT_RUN` (6), `SE_DOOR_C_OPEN` (6), `SE_GUITAR_HIT` (4), `SE_PHONE_CALL` (2), `SE_FOOT_WALK_WOMAN` (2), `SE_BODY_FALL_01` (2), `SE_CHEER_BIG` (2), `SE_TURN_PAGE` (2, custom `seBundleName: "event59"`), `SE_SMARTPHONE` (2), `SE_LINE_SEND` (2), `SE_REMINISCENCE` (2), `SE_RAIN_NORMAL_ROOM`, `SE_RAIN_GRD_HARD`, `SE_AUDIENCE_BIG`, `SE_HEKITENBANSOU_RANA`. *(Note: legacy typo/raw JP string `'スマホ音(着信音)'` also appears once!)*
- **Ambient rain / crowd cues** are triggered as ordinary SEs via `soundData` (no separate ambient channel key exists).

### 2.7 Camera / Zoom / Pan Directives — Verified Absent

- **0 / 26** official GBP `.asset` JSONs (including 2026 events `345`, `346`, `348`, `352`) contain any `cameraData`, zoom, pan, or dolly directive.
- All visual energy in official GBP comes from **cutaways (`BlackOut/In` + `bgchange_*`), slot choreography, mid-line `actionType: 4` motion swaps, `ShakeScreen`/`ShakeWindow`, and `scenario/effects` prefabs**.
- **BandoriTheater takeaway**: Treat smooth camera moves (`FOCUS_PUSH`, `FOCUS_RETURN`, `FOCUS_PAN`, `TRACK_DEFAULT`) as an **additive BandoriTheater Director Layer** (inspired by NotesTheater/SekaiTheater) that **strips cleanly** when exporting Bestdori-compatible `.asset` JSON.

---

## 3. Quantitative Directing Statistics (26 Official Episodes, Python-Verified)

Reproducible scripts in scratch: `analyze_corpus.py`, `deep_dive.py`, `check_linter_metrics.py`, `final_checks.py`.

### 3.1 Episode Structure, Dialogue Length & Line Breaks

| Metric | Value (26 unique eps, 1,510 JP / 1,265 CN lines) |
|---|---|
| Talk lines / episode | `min = 43`, `p50 = 58`, **`avg = 58.1`**, `p90 = 71`, `max = 75` |
| **JP chars / line** *(excl. `\n`)* | `min = 1`, `p50 = 21`, **`avg = 23.4`**, `p75 = 33`, **`p90 = 45`**, `p95 = 52`, `p99 = 66`, **`max = 79`** |
| **CN chars / line** *(excl. `\n`)* | `min = 1`, `p50 = 16`, **`avg = 18.4`**, `p75 = 26`, **`p90 = 36`**, `p95 = 42`, `p99 = 54`, **`max = 77`** |
| **JP newlines / line** | `0nl`: **810 (53.6%)**, `1nl`: **555 (36.8%)**, `2nl`: **145 (9.6%)**, `≥3nl`: **0 (0.0%!)** |
| **CN newlines / line** | `0nl`: **687 (54.3%)**, `1nl`: **445 (35.2%)**, `2nl`: **133 (10.5%)**, `≥3nl`: **0 (0.0%!)** |
| **CN / JP length ratio** | `18.4 / 23.4` = **`0.79×`** (21% shorter in Simplified Chinese) |
| **MyGO!!!!! line brevity** | `ev286` avg **12.5 JP / 9.8 CN**; `ev250` **15.5 JP / 11.8 CN**; `ev307` **16.1 JP / 14.4 CN**; `band_mygo_041` **17.4 JP / 14.6 CN** — ~35% shorter than classic HHW/PasuPare (`32.9–33.1 JP`)! |

> **Hard GBP invariant**: **0 out of 2,775** JP+CN lines contain **3 or more `\n`** characters! Every GBP dialogue box fits strictly in **1–3 visual rows**.

### 3.2 Scene Pacing, Transitions, Silence & Punctuation Rhythm

| Metric | Min | p50 | Avg | Max | Total |
|---|---:|---:|---:|---:|---:|
| Talk lines / scene *(split on BG swap `fxT=7`, n=65)* | 1 | **15** | **23.23** | 75 | 1,510 |
| BG changes (`fxT=7`) / episode | 0 | **2** | **2.15** | 9 | 56 |
| Location/time telops (`fxT=8`) / episode | 0 | **2** | **2.12** | 7 | 55 |
| BGM changes (incl. `00_Muon`) / episode | 0 | **2** | **2.00** | 6 | 52 |
| SE triggers / episode | 0 | **1** | **2.27** | 8 | 59 |
| Wait snippets (`actionType=0`) / episode | 0 | **2** | **4.50** | 31 | 117 |
| Window closes (`whenFinishCloseWindow=1`) / ep | 0 | **3** | **3.62** | 8 | 94 |

**JP Punctuation & Dramatic Rhythm (`n = 1,510`)**:
- Ellipsis (`……` / `…`): **720 lines (47.7%!)** — nearly *every other line* carries hesitation, breath, or trailing thought.
- Exclamation (`！`/`!`): **483 (32.0%)** | Question (`？`/`?`): **415 (27.5%)** | Em-dash (`――`): **23 (1.5%)**
- **Pure silence / gasp beats** (`…………`, `……っ`, `！？`, etc.): **84 lines (5.6%)** — critical for authentic GBP (especially MyGO!!!!!) tension!
- **Zero-gap `layout → talk` (`delay=0`)**: **100%** of transitions in raw GBP rely on **`progressType: 1`** (blocking wait for fade-in/out completion) rather than explicit `delay`! By contrast, BandoriTheater's absolute-timestamp timeline MUST convert `progressType: 1` into explicit transition durations (or risk zero-gap action→speech collisions!).

### 3.3 Motions, Expressions & Classic vs. Season 3 / MyGO!!!!! Evolution

**72 unique `motionName` values** and **20 unique `expressionName` values** appear across all 26 episodes (combining `talkData.motions` + `layoutData`).

**Biggest Era Shift Discovered (Classic 2017 vs. Modern S3/MyGO vs. 2026 JP)**:

| Era (Episode Count) | `nf*` (Neutral-Friendly) | `nnf*` (Neutral-Negative / Subdued) | Non-`"default"` `expressionName` |
|---|---:|---:|---:|
| **Classic 2017** (12 eps) | **387** | **0 (0.0%!)** | **0 / 633 (0.0%!)** |
| **Modern S3 / MyGO!!!!!** (10 eps) | 297 | **199** | **227 / 1,669 (13.6%)** |
| **2026 JP** (4 eps) | 134 | **50** | **85 / 690 (12.3%)** |

- **Why `expressionName` is `"default"` 2,680 times**: GBP bakes facial expressions directly into its Live2D `.mtn` motion clips. Classic GBP *never* separated `expressionName` from `motionName`; Season 3 / MyGO / 2026 introduced explicit cross-overrides (`12–14%` of entries) — e.g., `("nnf01", "sad01")`, `("", "sad01")`, `("nnf01", "serious01")`.
- **MyGO!!!!! & Ave NPCs (`36..40, 337, 338, 341`) top motions**: **`nnf03` (33), `nnf02` (32)**, `surprised01` (26), `nf03` (26), `smile01` (25), `nf02` (23), `nnf05` (22), `nnf01` (21), `nf05` (21), `nnf04` (20), `smile02` (15), `nf04` (15). `nnf*` **literally overtakes `nf*`!**
- **Classic chars (`1..25`) top motions** *(all 26 eps)*: `nf03` (80), `smile01` (74), `nf05` (68), `nf04` (67), `surprised01` (67), `nf02` (48), `smile03` (45), `smile02` (42), `serious01` (38), `sad01` (38), `eeto01` (23), `odoodo01` (20).
- **Top 15 overall motions**: `idle01` (277), `smile01` (224), `nf03` (215), `nf05` (196), `nf02` (162), `nf04` (160), `surprised01` (127), `smile02` (125), `sad01` (93), `smile03` (83), `serious01` (78), `nf01` (76), `nnf03` (62), `nnf02` (57), `nnf04` (45).
- **All 20 unique `expressionName` values**: `default` (2,680), `sad01` (87), `smile03` (50), `serious02` (32), `smile01` (32), `surprised01` (30), `serious01` (22), `sigh01` (15), `angry01` (13), `thinking03` (8), `serious03` (8), `bye01` (3), `kime01` (3), `angry02` (2), `shame01` (2), `sad03` (1), `sigh02` (1), `sad02` (1), `smile02` (1), `cry01` (1).
- **Top 12 `(motionName, expressionName)` pairs**: `("", "default")` 1,123, `("idle01", "default")` 229, `("smile01", "default")` 148, `("nf03", "default")` 141, `("nf05", "default")` 132, `("nf02", "default")` 108, `("nf04", "default")` 96, `("surprised01", "default")` 91, `("smile02", "default")` 81, `("smile01", "")` 76, `("nf03", "")` 73, `("nf05", "")` 64.
- **Character-signature motions observed**: `chuni01`/`chuni02` (**Ako only**), `niyaniya01` (**Moca only**), `pui01` (**Yukina, Ran**), `uziuzi01` (**Mashiro only**), `stare01` (**Arisa only**), `oowarai01` (Hina, Kasumi), `wink01` (Marina), `gattsu01` (Ako, Kokoro, Hagumi+Kaoru, Himari, Kasumi), `kime01` (Kokoro, Tsukushi, Hagumi, Eve, Lisa, Sakiko, Kaoru, Kasumi).
- **Full 72-motion vocabulary observed** *(for asset/linter fallback validation — per-model `.mtn` availability MUST still be checked!)*:  
  `ando01`, `angry01–05`, `awate01–02`, `bye01–02`, `chuni01–02`, `cry01`, `eeto01`, `gattsu01–02`, `idle01`, `jaan01`, `kandou02`, `kime01–05`, `nf01–05`, `nf_left01`, `nf_right01`, `niyaniya01`, `nnf01–05`, `nnf_left01`, `nnf_right01`, `nod01–02`, `odoodo01–02`, `oowarai01`, `pui01`, `sad01–03`, `serious01–03`, `shame01–02`, `sigh01–02`, `simizimi01`, `sing02`, `smile01–06`, `stare01`, `strange01`, `surprised01`, `thinking01–03`, `uziuzi01`, `wink01–02`.

### 3.4 Stage Formations, Visibility & Motion Repetition

| Metric | Exact Corpus Count | Share |
|---|---:|---:|
| **Duo `(3, 7)`** (Left + Right) | **759 talks** | **50.3%** |
| **Solo `(4,)`** (Center) | **655 talks** | **43.4%** |
| **Empty `()`** (offscreen / narration / establishing) | **74 talks** | **4.9%** |
| Asymmetric single `(3,)` or `(7,)` | 15 + 6 = 21 talks | 1.4% |
| **Trio `(3, 4, 7)`** (`-95/0/+95px` in `ev346_afterglow_2026`) | **1 talk** | **0.07%** |
| **4–5 member simultaneous formations** | **0 talks** | **0.0%!** |
| **Consecutive identical motion (same speaker, back-to-back)** | **9 / 231** | **3.90%** |
| **Consecutive identical motion (same char, any turn gap)** | **79 / 1,249** | **6.33%** |
| **Consecutive identical expression (same char)** | **744 / 917** | **81.13%** *(expected — `"default"` dominates)* |
| **Simultaneous multi-char motions inside one `talkData`** | **42 / 1,510** | **2.78%** |
| **Speaker visibility (`lipSyncMode=1, cid>0`)** | **1,326 onstage / 20 offstage** | **98.5%** *(excl. 7 `900000` duos → **>99.0% onstage**!)* |

> **Key Directing Insight**: Even in 5-member ensemble episodes (`ev001_popipa_sakura`, `band_mygo_041_finale`, both with **9 `appearCharacters`**), GBP almost **never** renders 4–5 models simultaneously — it rotates **1–2 active speakers** at `(4,)` or `(3, 7)`! For BandoriTheater (which renders 1920×1080 widescreen), 1–3 chars is the clean default, allowing 4–5 chars *only* for deliberate ensemble wide shots with explicit spacing (`-95/+95` pattern scaled to 16:9).

---

## 4. Complete Bandori Character & Band Voice Bible (All 9 Bands / 45 Characters)

> **Data provenance**: IDs, exact JP/CN/EN names, hex colors, Season 3 schools/years/classes, parts, heights, and birthdays for **all 40 playable characters (`1..40`)** are copied verbatim from Bestdori `/api/characters/{1..40}.json`. Speech samples are verbatim from our 26 downloaded episodes where present. For **Ave Mujica (5 members)**, IDs `337`/`338`/`341` and JP speech lines are verified from `band_mygo_001`/`010` and `ev307`; hex colors and school/role details for Umiri/Nyamu/Ave Mujica are marked as *franchise reference (not yet in Bestdori `characters_main`)*.  
> **Important JP Pronoun Trap**: Almost all GBP characters use **`私` (`わたし`)** as their default first-person pronoun — **do NOT force artificial quirks!** And **Sakiko Togawa (`341`)** famously speaks `わたくし` in audio while official GBP **subtitles write kanji `私`** (verified in `band_mygo_001`: `「いいえ……私１人の問題ですから」`).

### 4.1 Poppin'Party (`bandId: 1`) — Warm, Energetic, Optimistic

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 1 | 戸山 香澄 / 户山 香澄 / Kasumi Toyama | `#FF5522` | Gt+Vo | 花咲川 3-A | 156 / 7-14 | 私 | Hyper, starry-eyed, elongated vowels, impulsive (`キラキラドキドキ`, `〜っ！！`). Calls 有咲→有咲/あーりさ, 沙綾→沙綾, りみ→りみりん, たえ→おたえ. Sample (`band_popipa_001`): `「あーーりさっ！　おはよーっ！！」` |
| 2 | 花園 たえ / 花园 多惠 / Tae Hanazono | `#0077DD` | Gt | 花咲川 3-B | 164 / 12-4 | 私 | Deadpan, spacey, rabbit/meat-obsessed non-sequiturs, short calm lines. Calls members by first name (or 香澄). Sample (`band_popipa_001`): `「放課後、再テスト。数学」「学校に泊まり……」「……ちょっと、楽しそうかも」` |
| 3 | 牛込 りみ / 牛込 里美 / Rimi Ushigome | `#FF55BB` | Ba | 花咲川 3-B | 150 / 3-23 | 私 | Shy, polite-soft, choco-cornet lover, worries about others. Adds `ちゃん` (`香澄ちゃん`, `沙綾ちゃん`). Sample (`band_popipa_001`): `「そうなんだ……\nよかった。香澄ちゃん、ちゃんと勉強してきたんだね」` |
| 4 | 山吹 沙綾 / 山吹 沙绫 / Saya Yamabuki | `#FFCC11` | Dr | 花咲川 3-A | 157 / 5-19 | 私 | Reliable big-sister mediator, gentle wry teasing. First names (`香澄`, `有咲`, `りみ`). Sample (`band_popipa_001`): `「言ってたね。\n香澄、今日じゅうに帰れればいいけど」` |
| 5 | 市ヶ谷 有咲 / 市谷 有咲 / Arisa Ichigaya | `#AA66DD` | Key | 花咲川 3-A | 152 / 10-27 | 私 *(rarely うち)* | Classic tsundere straight-man, exasperated rough endings (`〜だろっ！`, `〜じゃねーか`). Signature motion: `stare01`. Calls 香澄→香澄, 沙綾→沙綾. Sample (`band_popipa_001`): `「こらっ、香澄っ！\nひっつくな、暑苦しいだろっ！」` |

### 4.2 Afterglow (`bandId: 2`) — Childhood-Friend Rock, Unpretentious Banter

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 6 | 美竹 蘭 / 美竹 兰 / Ran Mitake | `#EE0022` | Gt+Vo | 羽丘 3-A | 157 / 4-10 | 私 | Terse, guarded, secretly loyal (`いつも通り` catchphrase, motion `pui01`). First names (`モカ`, `ひまり`, `巴`, `つぐみ`). Sample (`band_afterglow_001`): `「……『いつも通り』だね」` |
| 7 | 青葉 モカ / 青叶 摩卡 / Moca Aoba | `#00CCAA` | Gt | 羽丘 3-A | 158 / 9-3 | あたし | Drawling, lazy-teasing, bread-obsessed (`〜っしょー`, `〜～`). Signature motion: `niyaniya01`. Calls ひまり→**ひーちゃん**, 蘭→蘭, つぐみ→つぐ, 巴→ともちん. Sample (`band_afterglow_001`): `「そんなこと言ってるけど～\nひーちゃん、Aメロんとこミスったっしょー」` |
| 8 | 上原 ひまり / 上原 绯玛丽 / Himari Uehara | `#FF9999` | Ba | 羽丘 3-A | 155 / 10-23 | 私 | Loud cheerful self-proclaimed leader, bubbly (`えいえいおー！`, `〜ってね〜！`). Calls all by first name/nickname (`モカ`, `蘭`, `巴`, `つぐ`). Sample (`band_afterglow_001`): `「うんうんっ、私達の幼なじみパワー最強って感じ！？\n我らAfterglowにコワイものなしっ！　ってね～！」` |
| 9 | 宇田川 巴 / 宇田川 巴 / Tomoe Udagawa | `#BB0033` | Dr | 羽丘 3-A | 168 / 4-15 | 私 | Tomboyish, cool big-sister (`〜な`, `〜だぞ`, `〜しとけよ？`). Calls all by first name. Sample (`band_afterglow_001`): `「……よし。 今の曲、いいカンジに仕上がってきたな」` |
| 10 | 羽沢 つぐみ / 羽泽 鸫 / Tsugumi Hazawa | `#FFEE88` | Key | 羽丘 3-A | 156 / 1-7 | 私 | Earnest, hardworking peacemaker, slight stammer when flustered (`つぐってる`). Adds `ちゃん` (`蘭ちゃん`, `ひまりちゃん`, `モカちゃん`, `巴ちゃん`). Sample (`band_afterglow_001`): `「蘭ちゃんの『いつも通り』は『いつも通り最高』っていう、\nいい意味の言葉だもんね！」` |

### 4.3 Hello, Happy World! (`bandId: 3`) — Theatrical Chaos & Pure Joy

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 11 | 弦巻 こころ / 弦卷 心 / Kokoro Tsurumaki | `#FFEE22` | Vo | 花咲川 3-E | 155 / 8-8 | あたし | Boundless rich-girl whimsy, ignores mundane logic (`ハッピー！`, `世界を笑顔に！`, `〜かしらっ`, `♪`). Sample (`band_hhw_001`): `「このあたしが楽しいことを探さないで、なにするの？」` |
| 12 | 瀬田 薫 / 濑田 薰 / Kaoru Seta | `#AA33CC` | Gt | 四ツ葉女大 1-C | 170 / 2-28 | 私 | Theatrical Shakespearean prince persona (`儚い` / "fleeting", `子猫ちゃん` / "little kitten", `ふ……`). Long poetic 3-line speeches. Sample (`band_hhw_001`): `「ああ……！　また……私の美しさのせいで……！\nかのシェイクスピア曰く、これは運命なのか。」` |
| 13 | 北沢 はぐみ / 北泽 育美 / Hagumi Kitazawa | `#FF9922` | Ba | 花咲川 3-E | 152 / 7-30 | **はぐみ** (3rd-person) | Sporty tomboy puppy energy. Nicknames: こころ→**こころん**, 薫→**かーくん**, 美咲→**みーくん**, 花音→かのちゃん. Sample (`ev001_popipa_sakura`): `「こころん！　まだお花見は終わってないよ！……はぐみ、絶対に逆転するから！」` |
| 14 | 松原 花音 / 松原 花音 / Kanon Matsubara | `#44DDFF` | Dr | 慶鵬女大 1-A | 156 / 5-11 | 私 | Timid, easily lost, stuttering (`ふえぇ…`, `ご、ごめんなさい……っ`), jellyfish-lover. Adds `ちゃん`/`さん`. Sample (`band_hhw_001`): `「ご、ごめんなさい……っ。\n私っ、道に迷って……」` |
| 15 | ミッシェル (奥沢 美咲) / 米歇尔 / Misaki Okusawa | `#006699` | DJ | 花咲川 3-E | 157 / 10-1 | 私 | Dry, exhausted straight-man surrounded by idiots (`はぁ…`, `やっぱ辞めておこうかな……？`). First names (`こころ`, `はぐみ`, `花音さん`, `薫さん`). Sample (`band_hhw_001`): `「なーんかこのバイト募集サイト、ちょっと怪しいし、\nやっぱ辞めておこうかな……？」` |

### 4.4 Pastel＊Palettes (`bandId: 4`) — Earnest Idol Industry Contrast

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 16 | 丸山 彩 / 丸山 彩 / Aya Maruyama | `#FF88BB` | Vo | 四ツ葉女大 1-B | 156 / 12-27 | 私 | Hardworking crybaby idol, polite (`です/ます`), flustered exclamations (`まんまるお山に彩りを！`). Calls 千聖→千聖ちゃん, 日菜→日菜ちゃん, 麻弥→麻弥ちゃん, イヴ→イヴちゃん. Sample (`band_pasupare_001`): `「おはようございますっ！」` |
| 17 | 氷川 日菜 / 冰川 日菜 / Hina Hikawa | `#55DDEE` | Gt | 慶鵬女大 1-B | 156 / 3-20 | あたし | Effortless genius, breezy elongated vowels (`るんっ♪`, `〜だよねー`, `〜じゃん`). Calls Sayo **おねーちゃん**. Sample (`band_pasupare_001`): `「じゃあじゃあ、ミーティング、はじめようよ！」` |
| 18 | 白鷺 千聖 / 白鹭 千圣 / Chisato Shirasagi | `#FFEEAA` | Ba | 四ツ葉女大 1-A | 152 / 4-6 | 私 | Composed former child actress, poised feminine endings (`〜かしら？`, `〜のよ`, `〜わね`), candid/sharp when realistic. Sample (`band_pasupare_001`): `「……次は、私が自己紹介していいかしら？」` |
| 19 | 大和 麻弥 / 大和 麻弥 / Maya Yamato | `#99DD88` | Dr | 慶鵬女大 1-B | 161 / 11-3 | **ジブン** (katakana) | Gear-nerd studio drummer, polite deferential (`〜ですね`, `ふへへ`), adds `さん` (`彩さん`, `千聖さん`). Sample (`ev008_pasupare_future`): `「ジブンもその名前には聞き覚えがありますね」` |
| 20 | 若宮 イヴ / 若宫 伊芙 / Eve Wakamiya | `#DDBBFF` | Key | 花咲川 3-B | 163 / 6-27 | 私 | Finnish-Japanese samurai fangirl (`ブシドー！`), ultra-polite, literal JP idioms (`寄り合い`→`ミーティング`). Sample (`band_pasupare_001`): `「おはようございます！　今日は寄り合いがあると聞いてきました！」` |

### 4.5 Roselia (`bandId: 5`) — Stoic Devotion, Gothic Aesthetics & Secret Softness

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 21 | 湊 友希那 / 凑 友希那 / Yukina Minato | `#881188` | Vo | 四ツ葉女大 1-A | 155 / 10-26 | 私 | Clipped, uncompromising, formal-cool (`〜わ`, `〜の`), obsessed with music/cats. Motion: `pui01`. Calls members by first name (`リサ`, `紗夜`, `あこ`, `燐子`). Sample (`band_roselia_001`): `「興味ない。……今日は入り時間早いの。急ぐから」` |
| 22 | 氷川 紗夜 / 冰川 纱夜 / Sayo Hikawa | `#00AABB` | Gt | 慶鵬女大 1-A | 161 / 3-20 | 私 | Strict perfectionist, polite to strangers (`〜でしょうか`), cool-composed to bandmates (`ええ。賛成よ`, `〜ね`). Calls 友希那→湊さん/友希那さん (early→gradual). Sample (`ev002_roselia_father`): `「３曲目は……このまま勢いにのっていくか、\n緩急をつけるべきか、考えどころね」` |
| 23 | 今井 リサ / 今井 莉莎 / Lisa Imai | `#DD2200` | Ba | 四ツ葉女大 1-A | 158 / 8-25 | **アタシ** (katakana) | Warm gyaru mom-friend, upbeat teasing (`友希那ーっ☆`, `ごめ〜ん！`, `〜だぞー？`). Sample (`band_roselia_001`): `「友希那ーっ☆\nアタシ、今から新しくできたアクセショップ行くんだ。」` |
| 24 | 宇田川 あこ / 宇田川 亚子 / Ako Udagawa | `#DD0088` | Dr | 羽丘 2-A | 148 / 7-3 | **あこ** (3rd-person) | Chuunibyou gamer kid (`超超カッコよかった！`, `暗黒`, `〜だもん！`). Signature motions: **`chuni01`/`chuni02`**. Calls Tomoe→**おねーちゃん**, Rinko→りんりん. Sample (`band_mygo_041_finale`): `「うん！　超超カッコよかったね！\nさっすが、おねーちゃんだよ！」` |
| 25 | 白金 燐子 / 白金 燐子 / Rinko Shirokane | `#BBBBBB` | Key | 四ツ葉女大 1-A | 157 / 10-17 | 私 | Soft-spoken, hesitant ellipses, gamer/costume seamstress. Calls あこ→あこちゃん. Sample (`band_roselia_001`): `「こんにちは。あこちゃん。\n……うん……今日も……かっこいいね」` |

### 4.6 Morfonica (`bandId: 21`) — Tsukinomori Elegance, Insecurity & Growth

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 26 | 倉田 ましろ / 仓田 真白 / Mashiro Kurata | `#6677CC` | Vo | 月ノ森 2-A | 154 / 2-19 | 私 | Anxious, poetic inner monologues (`lipSyncMode: 2`), soft apologetic. Signature motion: **`uziuzi01`**. Calls 透子/七深/つくし+`ちゃん`, 八潮さん/瑠唯さん. Sample (`band_morfonica_001`): `「し、失礼しました……」「はあ、ここならと思ったけど合唱部もダメだ……」` |
| 27 | 桐ヶ谷 透子 / 桐谷 透子 / Toko Kirigaya | `#EE6666` | Gt | 月ノ森 2-A | 164 / 12-16 | 私 *(rarely あたし/うち)* | Trendy fashion influencer gyaru (`マジ`, `〜じゃん！`, `ん～……`). Nicknames: ましろ→ましろっち, 瑠唯→瑠唯っち. Sample (`ev345_morfonica_2026`): `「ホントだ！\n理事長、マジ学生のときから理事長じゃん！」` |
| 28 | 広町 七深 / 广町 七深 / Nanami Hiromachi | `#EE7744` | Ba | 月ノ森 2-B | 157 / 6-16 | 私 | Unhurried, eccentric genius hiding behind `"普通"` ("normal"). Soft airy pacing; calls members `ちゃん` / 瑠唯さん. *(Not present in `band_morfonica_001` ep.1; profile verified from Bestdori API.)* |
| 29 | 二葉 つくし / 二叶 筑紫 / Tsukushi Futaba | `#EE7788` | Dr | 月ノ森 2-B | 150 / 9-15 | 私 | Striving class-rep bravado (`〜なの！`, `〜よ！`), cracks easily when praised/flustered. Formal `ごきげんよう` / `倉田さん` (early)→first-name/`ちゃん`. Sample (`band_morfonica_001`): `「もう、二葉だよ！\n学級委員長の二葉つくし！」` |
| 30 | 八潮 瑠唯 / 八潮 瑠唯 / Rui Yashio | `#669988` | Vn | 月ノ森 2-A | 169 / 11-19 | 私 | Hyper-rational, aloof polite (`〜ですね`, `〜でしょう`). Uses **surname+`さん`** (`倉田さん`, `桐ヶ谷さん`, `広町さん`, `二葉さん`). *(Not in ep.1; profile verified from Bestdori API.)* |

### 4.7 RAISE A SUILEN (`bandId: 18`) — Fierce Pro Ambition & Sharp Contrasts

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 31 | 和奏 レイ / 和奏 瑞依 / Rei Wakana (`LAYER`) | `#CC0000` | Ba+Vo | 芸術学院 3年 音楽科 | 172 / 1-13 | 私 | Mature, grounded, pragmatic pro session bassist; calm conversational tone. Calls たえ→おたえ. Sample (`band_ras_001`): `「妥協するわけじゃないけど」「けど、このままずっと打ち込みのギターでライブするの？」` |
| 32 | 朝日 六花 / 朝日 六花 / Rokka Asahi (`LOCK`) | `#AAEE22` | Gt | 羽丘 2-A | 155 / 7-17 | 私 | Earnest, starry-eyed PoPiPa fangirl, **Gifu dialect** (`でら`, `〜ってまった`). Polite to seniors (`ポピパさん`, `Afterglowさん`). Sample (`band_mygo_041_finale`): `「Afterglowさんの演奏、でらカッコよかった〜！」` |
| 33 | 佐藤 ますき / 佐藤 益木 / Masuki Sato (`MASKING`) | `#EEBB44` | Dr | 白雪 3-B | 170 / 5-12 | 私 *(often アタシ)* | Blunt delinquent-look exterior, sweet inside (`は？`, `〜のかよ？`). Sample (`band_ras_001`): `「は？　妥協すんのかよ？」` |
| 34 | 鳰原 令王那 / 鳰原 令王那 / Reona Nyubara (`PAREO`) | `#FF99BB` | Key | 加茂川中央 中3-7 | 162 / 3-25 | 私 | Idol-devoted dual mode: ultra-polite keigo (`です/ます`), calls CHU²→**`チュチュ様`**. Sample (`band_ras_001`): `「はいチュチュ様！\nただいまジャーキーをお持ちします！」` |
| 35 | 珠手 ちゆ / 珠手 知由 / Chiyu Tamade (`CHU²`) | `#00BBFF` | DJ | セロシア国際 3年 | 140 / 12-7 | **ワタシ** (katakana) | Arrogant genius producer, **code-switches English** (`No, thank you.`, `Sweet`, `Perfect`), jerky-obsessed. Sample (`band_ras_001`): `「ワタシがプロデュースするバンドは、\n全てがSweetでPerfectでなければならない！」` |

### 4.8 MyGO!!!!! (`bandId: 45`) — Raw Emotional Friction, Silence & Brevity

| ID | JP / CN / EN Name | Color | Part | S3 School / Yr / Cls | H / Bday | 1st Person | Style, Honorifics & Verified Corpus Example |
|---:|---|---|---|---|---|---|---|
| 36 | 高松 燈 / 高松 灯 / Tomori Takamatsu | `#77BBDD` | Vo | 羽丘 1-A | 155 / 11-22 | 私 | Quiet, vulnerable, poetic concrete imagery (stones, band-aids, leaves), heavy `……` pauses. Calls 祥子→**祥ちゃん**, 愛音→あのんちゃん, そよ→そよちゃん, 立希→りっきー. Sample (`band_mygo_001`): `「……本当に、やめちゃうの？」「犬の形の石……\nこっちは……猫かも」` |
| 37 | 千早 愛音 / 千早 爱音 / Anon Chihaya | `#FF8899` | Gt | 羽丘 1-A | 160 / 9-8 | 私 | Upbeat, approval-seeking, self-conscious monologues (`lipSyncMode: 2`), casual trendy cadence. Calls 燈→**ともりん**, そよ→そよりん, 立希→りっきー, 楽奈→らーなちゃん. Sample (`ev307_mygo_fork_ep2`): `「（あー……ともりん、かなり混乱してそう）」` |
| 38 | 要 楽奈 / 要 乐奈 / Rana Kaname | `#77DD77` | Gt | 花咲川 中3-A | 150 / 2-22 | 私 *(rare)* | Stray-cat minimal declarative utterances (often **≤12 JP chars**, no filler!). Matcha/guitar obsession. Sample (`band_mygo_020`): `「バンドやる。スコア見せて」` |
| 39 | 長崎 そよ / 长崎 爽世 / Soyo Nagasaki | `#FFDD88` | Ba | 月ノ森 1-A | 162 / 5-27 | 私 | Soft maternal veneer (`〜だよ？`, `祥ちゃん`) masking sharp passive-aggression/obsession when threatened. Calls 愛音→あのんちゃん, 燈→ともりん, 立希→りっきー. Sample (`band_mygo_001`): `「ずっと心配してたんだよ？\n学校休んでるし、返事も全然ないから――」` |
| 40 | 椎名 立希 / 椎名 立希 / Taki Shina | `#7777AA` | Dr | 花咲川 1-B | 156 / 8-9 | 私 | Short-tempered, protective of Tomori, blunt clipped interrogatives (`てか`, `なんで黙ってんの`, `は？`). Calls 祥子→祥子, 燈→燈. Sample (`band_mygo_001`): `「……燈が聞いてるんだけど。\nなんで黙ってんの」` |

### 4.9 Ave Mujica (`bandId: 46` in `all.1.json`, No Playable Cards Yet) — Gothic Aristocracy, Masks & Psychological Tension

| ID | JP / CN / EN Name (Stage Persona) | Color *(ref)* | Role / School *(ref)* | 1st Person | Style, Honorifics & Verified GBP Corpus Status |
|---:|---|---|---|---|---|
| **341** *(NPC verified)* | 豊川 祥子 / 丰川 祥子 / Sakiko Togawa (*Oblivionis*) | `#7799CC` *(ref)* | Key / 羽丘 1年 | **わたくし** *(spoken)* / **`私`** *(GBP kanji!)* | Crisp ojōsama register (`〜ですわ`, `〜ますの`, `〜でしょう？`, `〜ちょうだい`) masking pride, guilt & severity. Calls 燈→燈, そよ→そよさん (later)/そよ, 睦→睦. **Verified (`band_mygo_001`, `ev307`)**: `「……CRYCHICを、やめさせていただきますわ」「私は、睦の苦しみに気付きながらも手を差し伸べず、\nあげくAve Mujicaに利用した」` |
| **338** *(NPC verified)* | 若葉 睦 / 若叶 睦 / Mutsumi Wakaba (*Mortis*) | `#779977` *(ref)* | Gt / 月ノ森 1年 | 私 | Extreme economy of words, flat affective cadence, long silences (`…………`). **Verified (`band_mygo_001`, `band_mygo_010`)**: `「私は……バンド、楽しいって思ったこと一度もない」「……何の音楽を奏でるの？」` |
| **337** *(NPC verified)* | 三角 初華 / 三角 初华 / Uika Misumi (*Doloris*) | `#BB9955` *(ref)* | Gt+Vo / 花咲川 1年 | 私 *(daily)* / 僕 *(Doloris ref)* | Gentle, soft-spoken idol (sumimi) hiding yearning for Sakiko. Calls Sakiko **`さきちゃん`**. **Verified (`ev307_mygo_fork_ep2`)**: `「……CRYCHICのこと、聞きたくて」「さきちゃん……泣いてる……」` |
| *(TBD)* | 八幡 海鈴 / 八幡 海铃 / Umiri Yahata (*Timoris*) | `#335566` *(ref)* | Ba / 花咲川 1年 | 私 | Stoic, businesslike mercenary bassist (polite, dry, schedules/professionalism). *Not in our 26 GBP episodes (franchise reference).* |
| *(TBD)* | 祐天寺 にゃむ / 祐天寺 若麦 / Nyamu Yūtenji (*Amoris*) | `#AA4477` *(ref)* | Dr / 都立芸術学院 1年 | あたし / にゃむち | Ambitious beauty influencer streamer; pragmatic, sharp-tongued, theatrical ambition. *Not in our 26 GBP episodes (franchise reference).* |

---

## 5. BandoriTheater AI Story Harness, RAG Corpus & `BandoriOfficialLinter` Design

### 5.1 Staged Authoring Pipeline (Deterministic Locks + Official Format Bridge)

```
User Prompt + Target Band/Language/Duration
   │
   ▼ Stage 1 — Outline & Beat Planner (LLM)
   │  Outputs: 1–3 scenes, episode title, mood arc, target band/cast list,
   │           beat list (opening telop, banter/conflict, dramatic pause/00_Muon, climax, closing beat)
   │  Target size: 40–70 talk beats (GBP p50=58, p90=71) OR scaled to requested video length
   │
   ▼ Stage 2 — Deterministic Asset Resolver (NO LLM hallucinated IDs!)
   │  - Locks `characterId` + seasonal `costumeType` (`-2023` for S3/MyGO/Ave, `live_default` for stage)
   │  - Queries Asset Catalog for valid `bgId`/`bundle`, `bgm` (incl. `00_Muon` silence), `se`, `scenario/effects`
   │  - Queries RAG Vector Index (§5.2) for 3–5 authentic voice/banter/directing exemplars per scene
   │  - Attaches per-character allowed `motionName[]` + `expressionName[]` from actual downloaded Live2D model!
   │
   ▼ Stage 3 — Directed Beat Script Generator (LLM)
   │  Outputs BandoriTheater IR:
   │    - `scenes[]` with `bg`, `telop`, `bgm`, `transition` (`BlackOut/In` or `WhiteOut/In` + duration)
   │    - `beats[]` typed as: `say` (speaker, `lipSyncMode: 1|2`, body, motions[], optional `midLineMotion` delay),
   │      `duo_say` (`characterId: 900000` / chorus `0`), `wait` (`duration`), `se`, `bgm`, `effect`, `layout`,
   │      plus optional **additive `camera` hints** (`FOCUS_PUSH`, `FOCUS_PAN`, `FOCUS_RETURN`)
   │
   ▼ Stage 4 — `BandoriOfficialLinter` (§5.3)
   │  Deterministic validation against corpus-derived rules -> structured `diagnostics[]` (ERROR / WARN / INFO)
   │
   ▼ Stage 5 — Targeted Repair Loop (max 2–3 iterations)
   │  Auto-fixes deterministic issues (newline wrap, `lipSyncMode=2` on `（…）`, dedup motion, slot balance,
   │  missing `00_Muon`/pause gap) -> re-prompts LLM ONLY for ERROR-flagged lines (voice/length/plot)
   │
   ▼ Dual Export
      (A) BandoriTheater PixiJS/Live2D Headless Video Engine (with additive Camera + TTS audio/lipsync)
      (B) Bestdori-compatible `Base` `.asset` JSON (strips `camera`, maps `wait`/`layout`/`say` → `snippets[]`)
```

### 5.2 Bestdori Official Story Vector RAG Corpus (SQ8 / Float32 Contiguous Slab)

Reuse SekaiTheater/NotesTheater's contiguous `Float32Array` / `Int8Array` SQ8 vector index architecture (zero GC churn, fast cosine scan) with GBP-specific ingestion:

1. **Ingestion**: Crawl Bestdori `/api/explorer/{cn|jp}/assets/_info.json` → fetch `main` (73), `band` (8 bands incl. MyGO 41 eps), and `eventstory` (323 CN / 340 JP) → **guard against 14,451-byte SPA HTML fallbacks** and skip `Scenarioareasample.asset` + deduplicate `event235` vs `band/045` (`Scenarioband8-*`).
2. **Pairing**: Align CN and JP files by `scenarioSceneId` (verified identical `talkData` & `snippets` counts on `band_mygo_001`: 50/50 talks, 180/180 snippets!). Store CN text for Chinese generation and JP text for Japanese generation / pronoun anchoring.
3. **Dual Chunking Strategy**:
   - **Scene-level chunks** (split on `specialEffectData.effectType == 7` / `8`): avg ~23 lines, captures full directing arc (`bg`, `telop`, `bgm` cues, `00_Muon` drop, `whenFinishCloseWindow` pauses, `layout` slots, `nnf*` vs `nf*` ratio).
   - **Dialogue banter windows** (sliding 6–8 `talkData` lines, stride 3): captures crisp character-to-character voice, honorifics, comedic straight-man timing, and MyGO silence rhythms!
4. **Metadata Filter Schema** (for pre-vector bitmask filtering):
   ```json
   {
     "scenarioId": "band8-010",
     "storyType": "band|main|event|afterlive|birthday",
     "era": "classic|modern_s3|2026",
     "region": "cn|jp",
     "bandIds": [45],
     "characterIds": [36, 39, 338, 341],
     "bgIds": ["bg00053", "bg01010"],
     "telop": "羽泽咖啡店",
     "bgmIds": ["04_Nobiri", "00_Muon", "road"],
     "effectTags": ["BlackOut", "telop", "00_Muon"],
     "moodBucket": "tense|melancholy|everyday|comedy|live|inspirational",
     "hasMonologue": false,
     "nnfRatio": 0.44,
     "avgLineChars": 16.5,
     "sourceFile": "scenario/band/045_rip/Scenarioband8-010.asset"
   }
   ```
5. **Embedding Text Format**: Prefix each chunk with structured tags before the dialogue body so semantic queries like *"MyGO rainy rooftop tense argument"* or *"Afterglow studio banter Moca teasing Himari"* hit both plot and directing grammar:
   `[band:MyGO!!!!!] [loc:羽泽咖啡店] [bgm:04_Nobiri->00_Muon] [mood:tense] [chars:祥子,睦,灯,爽世]\n祥子(nnf05): 那么，灯同学。\n我来给你介绍大家\n...`

### 5.3 Concrete, Testable `BandoriOfficialLinter` Rules (Derived from Corpus Stats)

| Rule ID | Severity | Corpus Baseline | Check Logic & Threshold | Auto-Repair / LLM Hint |
|---|---|---|---|---|
| `LINE_LEN_JP` | `WARN`/`ERROR` | p90=45, p95=52, max=79 | JP chars (excl. `\n`): `WARN > 52`, `ERROR > 75`. Rana (`38`) / Mutsumi (`338`): `WARN > 22` unless climactic! | Split into 2 beats or tighten wording. |
| `LINE_LEN_CN` | `WARN`/`ERROR` | p90=36, p95=42, max=77 | CN chars (excl. `\n`): `WARN > 42`, `ERROR > 65`. Rana (`38`) / Mutsumi (`338`): `WARN > 18`. | Split into 2 beats preserving natural pause. |
| `LINE_BREAK_MAX` | `ERROR` | **0 / 2,775** have ≥3 `\n` | Max **2 newlines (3 visual rows)** per box; `WARN` if single visual row > 26 JP / 20 CN chars without break. | Deterministic wrap on punctuation (`。！？……，、`). |
| `VALID_ASSETS` | `ERROR` | 100% resolved | Every `characterId`, `costumeType`, `bgId`, `bgm`, `se`, `effectName` exists in resolved catalog (`00_Muon` allowed as BGM). | Swap to closest deterministic fallback from Stage 2. |
| `VALID_MOTION_EXPR` | `ERROR` | 72 motions / 20 exprs | Every `motionName` & `expressionName` MUST exist in that exact Live2D model's loaded `.model(.3).json`! *(Don't assume `nnf*` exists on un-updated classic models.)* | Map missing `nnf01..05` → `nf01..05`/`sad01`, missing `chuni*` → `kime01`/`smile01`. |
| `SPEAKER_VISIBLE` | `ERROR` | **>99.0% onstage** | When `lipSyncMode == 1` and `cid > 0` and `cid != 900000`, speaker MUST be onstage — *exempt* deliberate voiceovers on empty/black stage (`stage.size == 0`) or marked `offscreen: true`. | Auto-insert `layout.type=2` (enter) at free slot (`4`, `3`, or `7`). |
| `STAGE_CROWDING` | `WARN`/`ERROR` | Duo 50.3%, Solo 43.4%, Trio 0.07%, 4+ 0% | `WARN` at 3 simultaneous chars without `-95/+95` offsetX; `ERROR` at >3 chars unless `allowEnsembleWide: true`. | Exit least-recent non-speaking character before entering new speaker. |
| `MOTION_CONSEC_DEDUP` | `WARN` | Back-to-back **3.90%** (9/231); any-gap **6.33%** | Flag identical `motionName` on back-to-back lines by the same speaker (allow `"idle01"` or pure `"……"` silence beats). | Swap to sibling variant (`nf03`→`nf02`/`nf04`, `smile01`→`smile02`, `nnf03`→`nnf02`). |
| `EXPR_DEFAULTS_OK` | `INFO` | Classic 0%, S3/MyGO 13.6% non-default | Do NOT penalize repeating `expressionName: "default"` (81.1% in official GBP because expressions live inside `.mtn`!). | Only inject explicit `expressionName` override when model supports separate `.exp`. |
| `NO_ZERO_GAP_ACTION` | `ERROR` | GBP uses `pt=1` blocking (100%) | On BandoriTheater's timeline, any `BlackOut`/`BlackIn`/`WhiteOut`/`BG swap`/`layout move` followed immediately by `say` MUST carry explicit `waitMs ≥ transitionDurationMs` (no 0ms overlap!). | Auto-insert `wait` matching transition duration (default `500ms` classic / `1200–1500ms` MyGO). |
| `MONOLOGUE_LIPSYNC` | `ERROR` | 27/27 `lipSyncMode=2` are `（…）` | Text wholly wrapped in `（…）`/`(...)` MUST set `lipSyncMode: 2`; unvoiced narration/NPC `0` MUST set `lipSyncMode: 0`. | Deterministic patch. |
| `SCENE_PACING` | `WARN` | 58.1 lines/ep, 2.15 BG, 2.12 telop, 2.0 BGM, 4.5 waits | For full 40–75 line episode: `WARN` if 0 telops, 0 BGM transitions (or static BGM for >45 lines), 0 `wait`/`closeWindow` beats, or >45 lines on one BG without beat break. | Suggest scene break, `00_Muon` drop before climax, or `closeWindow: 1`. |
| `ERA_MOTION_TONE` | `INFO`/`WARN` | MyGO `nnf*` > `nf*` | For `mood: tense\|melancholy` or MyGO!!!!!/Ave Mujica casts, `WARN` if `nnf*` / `sad*` / `serious*` < 20% of motions (when model supports `nnf*`) — avoids overly bouncy smiles during angst! | Re-weight neutral motion picker toward `nnf01..05`. |
| `VOICE_PRONOUN_JP` | `WARN` | Corpus Voice Bible (§4) | JP checks: **CHU² (`35`)** uses `ワタシ` (not `あたし`/`僕`); **Maya (`19`)** uses `ジブン`; **Lisa (`23`)** uses `アタシ`; **Ako (`24`)** / **Hagumi (`13`)** use 3rd-person `あこ`/`はぐみ`; **Sakiko (`341`)** uses ojōsama endings (`ですわ`/`ますの`/`でしょう？`) — **explicitly ALLOW kanji `私` for Sakiko** (official GBP convention!). | Targeted line rewrite prompt referencing Voice Bible rule. |
| `VOICE_HONORIFICS` | `WARN` | Corpus Voice Bible (§4) | Check iconic call-names (e.g., Rokka uses `さん` for PoPiPa/Afterglow + Gifu cues occasionally; Rui uses surname+`さん`; PAREO uses `チュチュ様`; Uika calls Sakiko `さきちゃん`; Moca uses `ひーちゃん`; Hagumi uses `こころん`/`みーくん`/`かーくん`; Anon uses `ともりん`). | Flag drift + provide exact allowed call-name map. |
| `BANDORI_RHYTHM` | `INFO` | `……` 47.7%, pure silence 5.6%, `closeWindow` 6.2% | For 40+ line episodes: `INFO` if ellipsis ratio < 15% (especially MyGO/Roselia/Morfonica), or zero reaction beats (`……`, `えっ？`, `duo_say`), or zero `closeWindow: 1` beats. | Insert 1–2 beat silences (`0.8–2.0s`) or joint reaction (`900000`). |
| `DUO_SENTINEL` | `ERROR` | 7 duo (`900000`), 8 chorus (`0`) | When `windowDisplayName` joins 2 onstage actors (`A・B`), emit `characterId: 900000` (with simultaneous `motions[]` for both!) and 3–4 actors → `characterId: 0`. | Deterministic rewrite. |
| `MIDLINE_MOTION_SAFETY` | `WARN` | 904 `at=4`, 92.2% async | When emitting mid-line `delay` motion swap, require `delay < estimatedVoiceDuration - 0.5s` so pose doesn't trigger after line finishes! | Clamp or drop trailing swap. |
| `BOUNDS_SELECTABLE` | `ERROR` | `main001` stub bug | Any `actionType: 3` MUST have `0 <= referenceIndex < selectableData.length`. | Strip dangling snippet on export. |

### 5.4 Verification Checklist for Downstream Implementation
- [ ] Unit-test `BestdoriScenarioParser` against **all 48 scratch JSONs** (must reject 14,451 B HTML fallback, skip `Scenarioareasample`, handle `main001` dangling `actionType: 3`, handle `characterId: 900000` & `0`, handle `ev346` nonzero `sideFromOffsetX`, handle `band_mygo_020[21]` `requirePlaySound: 1`).
- [ ] Unit-test `BandoriOfficialLinter` against the **26 real official JP episodes**: **0 `ERROR`s** on real official episodes (validating that thresholds match genuine GBP practice with zero false-positive storms, including Sakiko's kanji `私` and `"default"` expressions!).
- [ ] Verify Live2D model asset lookup (`04-bandori-assets-and-live2d.md`) confirms exact `.mtn` motion lists for classic vs. `-2023` models and NPC IDs `337`/`338`/`341`.

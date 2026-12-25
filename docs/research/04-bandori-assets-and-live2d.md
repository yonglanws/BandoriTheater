# 04 — BanG Dream! Asset Sources, Live2D Format Verification & Resolver Architecture

> **Research Date:** 2026-12-25 (Bestdori API `Last-Modified`: `Thu, 24 Dec 2026 07:21–07:22 GMT`)
> **Owner:** `@asset-research`
> **Scratch Artifacts:** `C:\Users\21557\.gemini\antigravity\brain\932bdf0b-5f9c-4cfc-8b3c-f34f3b0f7442\scratch\research\assets` (outside repo)
> **Scope:** Live-verified Bestdori API/CDN probes, `A-kirami/bestdori-live2d-downloader` code audit, byte-level format proofs (Live2D, BG, BGM, SE, voice, scenario), mirror/repo liveness checks, and BandoriTheater's Asset Resolver & Catalog Architecture.

---

## Executive Summary (Key Findings)

1. **Bestdori is alive, fresh, and serves ALL assets — including MyGO!!!!! and Ave Mujica.** Every core JSON API and `/api/explorer/{region}/assets/_info.json` manifest returned HTTP `200 OK` on 2026-12-25 with `Last-Modified: Thu, 24 Dec 2026`.
2. **100% of verified BanG Dream! GBP Live2D models are Cubism 2.1 (`.moc`), NOT Cubism 3/4/5 (`.moc3`).** Byte-level inspection confirms `b"moc\x0b"` (version byte `0x0B` = `11`), `.mtn` text motion curves, `.exp.json` expressions, and Cubism 2 `physics.json` across **classic 2017 (`001_school_winter`)**, **MyGO!!!!! 2023 (`036_casual-2023`)**, **MyGO!!!!! latest (`040_live_event_325_sr`)**, **Ave Mujica 2023 (`337_casual-2023`)**, and **late-2026 Event 350 (`035_live_event_350_ur`)**. Online guides claiming `.moc3` for GBP Bestdori assets are inaccurate.
3. **Ave Mujica is a hidden gap in Bestdori's metadata APIs.** `Ave Mujica` exists as `bandId: 46` in `/api/bands/all.1.json` (not in `bands/main.1.json`), and **26 Live2D bundles** exist under prefixes `337`–`341` in `jp`/`cn`/`en`/`tw` asset indexes — **but character IDs `337`–`341` are completely absent from `/api/characters/all.5.json` and `/api/costumes/all.5.json`!** BandoriTheater needs a curated supplemental catalog overlay for Ave Mujica.
4. **Cross-bundle asset resolution via `buildData.asset` is mandatory.** Newer MyGO!!!!! and Ave Mujica costumes split `texture_00.png` (in `{id}_general`) and `texture_01.png` (in `{id}_{costume}`), except `338_casual-2023` (Mutsumi), which includes both `texture_00.png` and `texture_01.png` directly. Some late costumes (e.g., `035_live_event_350_ur`) also override `.mtn` files inside the costume bundle.
5. **Bestdori has NO CORS headers and returns `200 text/html` SPA shells for missing/non-`_rip` URLs.** `OPTIONS` returns `405` with no `Access-Control-Allow-Origin`. BandoriTheater **must** fetch assets server-side, verify `Content-Type` (reject `text/html`), cache locally, and serve them to headless Chromium from its own local origin.
6. **GBP scenario backgrounds are anamorphic `1024×1024` (1:1) PNG-8 indexed images, NOT 16:9.** Both `bg00001.png` (classic 2017) and `bg03910.png` (newest) are `1024×1024`, 8-bit palette PNGs (`color_type=3`), visually squeezed horizontally. Renderers must apply horizontal un-squeeze calibration instead of naive cover-cropping a 1:1 frame.
7. **Audio assets are LAME 3.99r VBR MP3s transcoded from CRI ADX2 `.acb` with NO loop metadata.** Scenario BGMs, SEs, and voices are `32000 Hz` MPEG1-L3; song BGMs (`sound/bgmNNN`) are `48000 Hz` MPEG1-L3.

---

## 1. Audit of `A-kirami/bestdori-live2d-downloader`

- **Repository:** `https://github.com/A-kirami/bestdori-live2d-downloader`
- **Cloned HEAD:** `fc13183a15df88633cb2cd7f0ab95d9d665abd94` (`2026-07-30 17:43:27 +0800`, tag `v2.0.0`)
- **Language / License:** Go `1.23.4` (`go.mod:3`), **MIT License** (`LICENSE:1-21`, Akirami)

### 1.1 How It Resolves & Downloads Bestdori Live2D Assets

| Step | Mechanism | Source Reference |
| --- | --- | --- |
| Server config | Iterates ordered region tags `["jp", "cn", "en", "kr", "tw"]`. Templates `BaseAssetsURL = https://bestdori.com/assets/{s}` and `AssetsIndexURL = https://bestdori.com/api/explorer/{s}/assets/_info.json`. | `pkg/config/config.go:55-73` |
| Band & character list | Fetches `/api/bands/main.1.json`, `/api/characters/all.2.json`, and `/api/characters/all.5.json` (cached 24h on disk under `./live2d_chara_cache`). Filters out `id > 1000` (mob NPCs `1001–1191` and placeholders `9901–9915`). | `pkg/api/client.go:167-291`, `pkg/config/config.go:85-86` |
| Localization priority | `selectLocalizedName` picks array index order `[3, 2, 0, 1]` = **SC (`zh-CN`) → TC (`zh-TW`) → JP → EN**. Special-cases ID `15` (Michelle / 奥泽 美咲) and supplies fallback color `#DD33CC` for ID `601` (un-costumed Misaki). | `pkg/api/client.go:205-207`, `218-220`, `357-371` |
| Costume discovery | Unions `live2dAssetBundleName` from `characters/all.5.json` `seasonCostumeListMap` with keys of `assets_info_{region}.json["live2d"]["chara"]`. First region in `ServerTags` wins per bundle key. Excludes `*_general` from selectable costumes. | `pkg/api/client.go:406-454`, `699-751` |
| Costume naming | Matches `assetBundleName` against `/api/costumes/all.5.json` `description`; falls back to `/api/events/all.5.json` for `event_XXX_story_YY`, year-suffix stripping (`-YYYY`), and hardcoded dictionary/regex rules (`casual`, `school_winter`, `sumimi`, `bili_` prefix stripping, `miku_*`, etc.). Disambiguates duplicate CN names per character by appending JP name. | `pkg/api/client.go:467-616`, `pkg/naming/costume.go:1-174`, `pkg/naming/patterns.go:1-202` |
| `buildData.asset` fetch | Downloads `{BaseAssetsURL}/live2d/chara/{costume}_rip/buildData.asset`, parses `Base` JSON into `BuildData{Model, Physics, Textures[], Transition, Motions[], Expressions[]}`. Strips `.bytes` suffix from `model` and `motions[]` filenames; appends `.png` if a texture lacks an extension. | `pkg/api/client.go:783-834`, `pkg/model/types.go:13-43` |
| Asset download | Fetches each file from `{BaseAssetsURL}/{bundleFile.BundleName}_rip/{bundleFile.FileName}` (honoring cross-bundle `bundleName` such as `live2d/chara/036_general`!). Uses atomic `.tmp` + rename and checks `Content-Type: text/html` to reject SPA error pages. | `pkg/downloader/downloader.go:90-134` (`text/html` at `:128`), `190-248` |
| Output layout & `model.json` | Saves `data/model.moc`, `data/physics.json`, `data/textures/*.png`, `data/motions/*.mtn`, `data/expressions/*.exp.json`, and synthesizes Cubism 2 `model.json`. | `pkg/downloader/downloader.go:339-485`, `707-745` |

### 1.2 Notable Quirks, Gaps & Bugs to Avoid in BandoriTheater

1. **Aggressive concurrency, zero retry/backoff:** Defaults to `MaxConcurrentDownloads = 20` and `MaxConcurrentModels = 3` (`pkg/config/config.go:96-97`) = **up to 60 concurrent HTTP requests** to Bestdori, with no retry/backoff on 429/5xx (`pkg/downloader/downloader.go:190-248`).
2. **Misses Ave Mujica (`337`–`341`) completely:** `GetCharacterInfoList` (`pkg/api/client.go:241-288`) reads `/api/characters/all.5.json`, which omits IDs `337`–`341`.
3. **Hardcoded `model.json` ignores `buildData.asset` metadata:** `createModelData` (`pkg/downloader/downloader.go:416-434`) hardcodes `version: "Sample 1.0.0"` (`:418`), `layout: {center_x: 0, center_y: 0, width: 2}` (`:419-423`), and `hit_areas_custom` (`:424-429`), and drops `transition` (`*TransitionData.asset`), `praramGeneralA`, and `paramLoop`.
4. **Hardcoded filename rename:** Writes every `.moc` to `data/model.moc` (`pkg/downloader/downloader.go:467`) and every physics file to `data/physics.json` (`:480`, `allowNotFound: true` at `:485`); `getFileType` (`:339-354`) matches `strings.HasSuffix(filePath, "model.moc")` (`:341`) and `"physics.json"` (`:343`).
5. **Minor bug in error formatting:** `pkg/api/client.go:705` formats `s` (empty struct) instead of `tag` in `fmt.Errorf("未定义的 Bestdori 服务器标签: %s", s)`.
6. **Region order mismatch for BandoriTheater:** Tool defaults to `jp → cn → en → kr → tw` (`pkg/config/config.go:55-57`), whereas BandoriTheater should prefer **`cn → jp → en → tw → kr`** for CN-localized metadata/stories while pulling JP-only latest releases.

---

## 2. Live Bestdori API, Region Matrix & Alternative Mirrors (Probed 2026-12-25)

### 2.1 HTTP Headers, Caching, Cloudflare & CORS

All Bestdori endpoints sit behind **Cloudflare** (`server: cloudflare`, `cf-ray: *-HKG`).

| Endpoint Type | Status | `Content-Type` | `Cache-Control` | `cf-cache-status` | `Access-Control-Allow-Origin` |
| --- | --- | --- | --- | --- | --- |
| `/api/*.json` & `/api/explorer/{r}/assets/_info.json` | `200` | `application/json` | `max-age=60, must-revalidate` | `DYNAMIC` | **None** (`OPTIONS` → `405`, `Allow: None`) |
| `/assets/{r}/..._rip/*.json` | `200` | `application/json` | `max-age=14400, must-revalidate` | *(origin)* | **None** |
| `/assets/{r}/..._rip/*.png` | `200` | `image/png` | `max-age=14400` | *(origin)* | **None** (`OPTIONS` → `405`) |
| `/assets/{r}/..._rip/*.mp3` | `200` / `206` | `audio/mpeg` | `max-age=14400` | *(origin)* | **None** (Byte-Range `206` works!) |
| `/assets/{r}/..._rip/*.moc`, `*.asset`, `*.mtn` | `200` / `206` | `application/octet-stream` | `max-age=14400` | *(origin)* | **None** (Byte-Range `206` works!) |
| `/assets/{r}/live2d/chara/001_school_winter` (missing `_rip`!) | **`200`!** | **`text/html`** | — | — | **SPA Fallback Trap!** (`<!DOCTYPE html><...`) |
| `/robots.txt` | `200` | `text/html` | — | — | Also returns SPA shell (no restrictive `robots.txt` file served). |

> [!WARNING]
> **Two mandatory HTTP guards:**
> 1. **No CORS:** Browser/PixiJS pages cannot fetch `https://bestdori.com` directly from another origin. Always download server-side into local cache and serve from BandoriTheater's local HTTP server.
> 2. **SPA 200 HTML Trap:** Non-existent paths or paths missing `_rip` return `HTTP 200` with `Content-Type: text/html` instead of `404`. Always reject responses whose `Content-Type` starts with `text/html` (or fails magic-byte / JSON validation).

### 2.2 Core Catalog API Endpoints (All Verified HTTP `200 OK`)

| Endpoint | Size (Bytes) | Entries | Notes |
| --- | --- | --- | --- |
| `/api/bands/main.1.json` | `775` | `8` | Main playable bands only: `1` Poppin'Party, `2` Afterglow, `3` HHW, `4` Pastel*Palettes, `5` Roselia, `18` RAISE A SUILEN, `21` Morfonica, `45` MyGO!!!!! (**NO Ave Mujica!**) |
| `/api/bands/all.1.json` | `16,068` | `117` | Includes **`46`: `Ave Mujica`**, **`85`: `CRYCHIC`**, **`74`: `MyGO!!!!!×獅白ぼたん`**, collabs, and combo units. |
| `/api/characters/main.3.json` | `13,088` | `40` | IDs `1`–`40` (PoPiPa `1–5`, Afterglow `6–10`, HHW `11–15`, PasuPare `16–20`, Roselia `21–25`, Morfonica `26–30`, RAS `31–35`, MyGO!!!!! `36–40`). |
| `/api/characters/all.2.json` | `55,538` | `268` | Lightweight character roster (same count as `all.5.json`). |
| `/api/characters/all.5.json` | `539,308` | `268` | Full roster including `characterName[5]`, `firstName`, `lastName`, `nickname`, `bandId`, `colorCode`, `seasonCostumeListMap`. Contains `335` (ましろスライム), `336` (ゴブリン), `601` (奥沢 美咲), `1001–1191` (mobs), `9901–9915` (placeholders). **Omits `337`–`341` (Ave Mujica)!** |
| `/api/costumes/all.5.json` | `682,674` | `2,481` | Keys: `characterId`, `assetBundleName`, `description[5]`, `publishedAt[5]`. MyGO counts: `{36: 14, 37: 14, 38: 11, 39: 12, 40: 13}`. **0 entries for `337`–`341` (Ave Mujica)!** |
| `/api/events/all.5.json` | `439,844` | `353` | IDs `1`..`352` + `5001` (TW special). Latest event `352`: `"Stars in my heart"` (`startAt: 1797746400000`). |
| `/api/songs/all.5.json` | `407,458` | `846` | `tag`, `bandId`, `jacketImage`, `musicTitle[5]`, `publishedAt`, `closedAt`, `difficulty`. |
| `/api/songs/all.7.json` | `693,719` | `846` | Same as `all.5` plus `length`, `notes`, `bpm`. Includes CN-only IDs `10001`–`10005`. |

**Array localization index convention across all Bestdori APIs:** `[0]=jp, [1]=en, [2]=tw, [3]=cn, [4]=kr` (any slot may be `null`).

### 2.3 All 9 Bands Status as of Late 2026 (`2026-12-25`)

| `bandId` | Band | In `bands/main.1` | Character IDs | In `characters/all.5` | In `costumes/all.5` | Live2D Bundles (JP) |
| --- | --- | --- | --- | --- | --- | --- |
| `1` | Poppin'Party | Yes | `1–5` | Yes | Yes | Yes |
| `2` | Afterglow | Yes | `6–10` | Yes | Yes | Yes |
| `3` | Hello, Happy World! | Yes | `11–15` (+`601` Misaki) | Yes | Yes | Yes |
| `4` | Pastel*Palettes | Yes | `16–20` | Yes | Yes | Yes |
| `5` | Roselia | Yes | `21–25` | Yes | Yes | Yes |
| `18` | RAISE A SUILEN | Yes | `31–35` | Yes | Yes | Yes |
| `21` | Morfonica | Yes | `26–30` | Yes | Yes | Yes |
| `45` | **MyGO!!!!!** | Yes | `36–40` (Tomori `#77BBDD`, Anon `#FF8899`, Rāna `#77DD77`, Soyo `#FFDD88`, Taki `#7777AA`) | Yes (`kr=null`) | Yes (`64` entries) | **87** JP / **88** CN (`87 + bili_036_collabo_ur`) (`036`:18, `037`:18, `038`:16, `039`:16, `040`:19 incl. `_general`) |
| `46` | **Ave Mujica** | **No** (only `bands/all.1`) | **`337–341`** (verified below) | **No** | **No** | **26** JP/CN/EN/TW (`0` KR) |

**Verified Ave Mujica ID → Member mapping** (confirmed directly from `/api/explorer/jp/assets/live2d/chara/{id}_casual-2023.json` `.moc` filenames):

| ID | Member (JP / CN / EN) | Verified `.moc` Prefix | Total Bundles (incl. `_general`) | Verified Costume Bundle Keys |
| --- | --- | --- | --- | --- |
| `337` | 三角初華 / 三角初华 / Uika Misumi | `uika_casual-2023.moc` | `7` (`6` costumes) | `casual-2023`, `casual-2023_nocap`, `event_297_story_01`, `school_summer-2023`, `school_winter-2023`, `sumimi` |
| `338` | 若葉睦 / 若叶睦 / Mutsumi Wakaba | `mutsumi_casual-2023.moc` | `5` (`4` costumes) | `casual-2023`, `event_297_story_01`, `school_summer-2023`, `school_winter-2023` |
| `339` | 八幡海鈴 / 八幡海铃 / Umiri Yahata | `umiri_casual-2023.moc` | `5` (`4` costumes) | `casual-2023`, `event_297_story_01`, `school_summer-2023`, `school_winter-2023` |
| `340` | 祐天寺にゃむ / 祐天寺若麦 / Nyamu Yūtenji | `nyamu_casual-2023.moc` | `3` (`2` costumes) | `casual-2023`, `event_297_story_01` |
| `341` | 豊川祥子 / 丰川祥子 / Sakiko Togawa | `sakiko_casual-2023.moc` | `6` (`5` costumes) | `casual-2023`, `event_297_story_01`, `jh_school_winter-2023`, `school_summer-2023`, `school_winter-2023` |

*(Note: CN also has `9` Bilibili-exclusive `bili_*` Live2D bundles including MyGO CN-only **`bili_036_collabo_ur`**, plus **`356_general` / `356_siamese_collabo_2026`**!)*

### 2.4 Asset Explorer Index Comparison Across All 5 Regions

Manifest URL: `https://bestdori.com/api/explorer/{region}/assets/_info.json`
Sub-bundle listing URL: `https://bestdori.com/api/explorer/{region}/assets/{bundlePath}.json` (returns JSON `string[]` of files)
Raw file download URL: `https://bestdori.com/assets/{region}/{bundlePath}_rip/{fileName}`

| Region | `_info.json` Size | `live2d.chara` | MyGO (`036–040`) | Ave Mujica (`337–341`) | `bg.scenarioN` | `sound.bgmN` (Songs) | `sound.scenario.bgm` | `sound.se` | `voice.scenario` | `scenario.eventstory` | `scenario.band` | `scenario.main` | `movie.mv` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`jp`** | `628 KB` | **`3,674`** | `87` | `26` | `135` | `845` | `394` | `208` | `3,350` | `340` | `8` | `76` | `202` |
| **`cn`** | `635 KB` | `3,580` | **`88`** | `26` | `131` | `807` | `386` | `199` | `3,208` | `323` | `8` | `76` | `196` |
| **`en`** | `610 KB` | `3,604` | `87` | `26` | `128` | `826` | `384` | `196` | `3,281` | `332` | `8` | `76` | `192` |
| **`tw`** | `594 KB` | `3,530` | `85` | `26` | `131` | `784` | `383` | `196` | `3,220` | `327` | `8` | `76` | `190` |
| **`kr`** | `365 KB` | `2,395` | **`0`** | **`0`** | `95` | `473` | `264` | `125` | `2,093` | `205` | `7` | `51` | `162` |

> **KR is frozen prior to MyGO!!!!!** (`0` MyGO, `0` Ave Mujica, `band` = 7). Keep `kr` strictly last in fallback order.

**Verified Category URL Patterns:**

| Asset Category | Explorer Listing URL Pattern | Download URL Pattern | Notes |
| --- | --- | --- | --- |
| Live2D model | `/api/explorer/{r}/assets/live2d/chara/{bundle}.json` | `/assets/{r}/live2d/chara/{bundle}_rip/{file}` | Always resolve cross-bundle refs from `buildData.asset`. Also has `live2d/chara_tutorial`. |
| Background (full) | `/api/explorer/{r}/assets/bg/scenario{N}.json` | `/assets/{r}/bg/scenario{N}_rip/bg{ID:05d}.png` | `N = floor(ID / 10)` (`scenario0`..`scenario391`, `1,421` total entries in JP incl. `.bundle`/`dm.txt`). |
| Background (thumb) | `/api/explorer/{r}/assets/story/bg/background{NNN}.json` | `/assets/{r}/story/bg/background{NNN}_rip/bg{ID:05d}_s.png` | `256×256` PNG-8 thumbnails for fast catalog inspection. |
| Song BGM | `/api/explorer/{r}/assets/sound/bgm{NNN}.json` | `/assets/{r}/sound/bgm{NNN}_rip/bgm{NNN}.mp3` | `845` bundles (`bgm001`..`bgm848`). Plus `sound/bgm` (12 Garupa Cup titles). |
| Scenario BGM | `/api/explorer/{r}/assets/sound/scenario/bgm/{name}.json` | `/assets/{r}/sound/scenario/bgm/{name}_rip/{file}.mp3` | **`394` story BGMs!** Note mixed casing between folder (`03_normal`) and file (`03_Normal.mp3`) — always read explorer list! Includes `mygo_01_*`..`mygo_04_*`, `crychic_01*`, mood tracks (`03_normal`, `04_nobiri`, `05_sirious`, `06_comedy_dotabata`, `07_comedy`, `08_sad`, `09_ending`, `10_kandou`, `11_rain`, `15_unrest`, `17_pinch`). |
| SE (Sound Effects) | `/api/explorer/{r}/assets/sound/se/{bundle}.json` | `/assets/{r}/sound/se/{bundle}_rip/{SE_NAME}.mp3` | **`208` bundles** (`185` `event*` + `23` named incl. `animeremake`, `mygo1_pre`, `mygomujica_1`). Note `/sound/se/common.json` is `404`; shared UI SEs live under `sound/common` (`39` entries). |
| Scenario Voice | `/api/explorer/{r}/assets/sound/voice/scenario/{bundle}.json` | `/assets/{r}/sound/voice/scenario/{bundle}_rip/{voiceId}.mp3` | `3,350` scenario voice bundles (e.g. `bandstory1`, `area_opening_story*`, `actionset`, `afterlivetalk`). Also `sound/voice/{backstage,birthday,gacha,ingame,loginbonus,newsituationintroduction,system,systeminteraction}` and `sound/voice_stamp` (`130`). |
| Scenario Script | `/api/explorer/{r}/assets/scenario/{cat}/{id}.json` | `/assets/{r}/scenario/{cat}/{id}_rip/{name}.asset` | Categories: `eventstory` (`340`), `band` (`8`, MyGO=`045` → `Scenarioband8-001..008.asset`), `main` (`76`), `birthdaystory` (`246`), `afterlivetalk` (`9`), `actionset` (`21`), `effects` (`468`), `loginstory` (`79`), `area_opening_story` (`7`), `backstagestory` (`2`), `digeststory` (`5`), `precedingstory` (`5`). |
| Movies / MV | `/api/explorer/{r}/assets/movie/mv/{music_video_NNN}.json` | `/assets/{r}/movie/mv/{music_video_NNN}_rip/music_video_NNN.mp4` | Includes both `.mp4` and raw CRI `.usm` chunks (`rgmv_104-001.usm`..`061.usm`). Also `animation_episode` (`18`), `login` (`24`), `trailer` (`5`). |

### 2.5 Alternative Public Mirrors, APIs & GitHub Ecosystem (Live-Checked)

| Resource / URL | Live Check (2026-12-25) | What It Provides / Relevance |
| --- | --- | --- |
| `https://bestdori.com/` | `200 OK` (Cloudflare) | **Primary & only comprehensive live CDN** for GBP Live2D, BG, BGM, SE, voice, and scenario JSON. |
| `https://bandori.party/api/cards/` & `https://i.bandori.party/u/c/*.png` | `200 OK` (`i.bandori.party/` root `403`, direct PNG `200`, no CORS) | Card metadata (`2,359` cards), card art & transparent chibis only — **no Live2D, BG, BGM, or scenarios**. |
| `https://star.moe/` | `200 OK` (`server: edgeone makers`) | Live frontend domain in StarMoe ecosystem (note: `moenotes.moe`, `haneoka.moe` failed TLS). |
| `https://github.com/A-kirami/bestdori-live2d-downloader` | `200 OK` (MIT, cloned) | Go TUI downloader; reference for `buildData.asset` + naming rules. |
| `https://github.com/WindowsSov8forUs/bestdori-api` | `200 OK` | Python Bestdori API wrapper (Go sibling: `bestdori-api-go`). |
| `https://github.com/6QHTSK/Bestdori-Proxy` | `200 OK` | Go reverse proxy / chart aggregator demonstrating `jp→en→tw→cn→kr` fallback. |
| `https://github.com/Chorus-ACE/DoriKit` | `200 OK` | Swift Bestdori API framework with pre-cache pattern. |
| `https://github.com/HELPMEEADICE/BANDORI-PET-REV` | `200 OK` | Desktop pet (PySide6 + Live2D) with 50+ characters / 3,000+ outfits metadata mapping ideas. |
| `https://github.com/ci-ke/BangDream-story` | `200 OK` | Plain-text story archive (`.txt` — useful cross-check, lacks directing JSON). |
| `https://github.com/Nicklas373/GarupaAssetDownloader` | `200 OK` | Legacy Bash downloader targeting `bandori.top` (note: `bandori.top` is now dead!). |
| `https://github.com/haneoka-gakuen/ournotes-data-pipeline` & `haneoka` | `200 OK` | ***BanG Dream! Our Notes*** (separate newer game!) data pipeline & database — primary community source if BandoriTheater ever expands to *Our Notes* assets (MyGO!!!!! / Ave Mujica newer game content). |
| `https://github.com/StarMoe-org/moenotes` | `200 OK` | *Our Notes* web archive (Live2D browser, story player). |
| `https://github.com/guansss/pixi-live2d-display` & `RaSan147/pixi-live2d-display` | `200 OK` | PixiJS Live2D plugins (Cubism 2.1 + Cubism 4 support). |
| `https://github.com/Eikanya/Live2d-model` | `200 OK` | General community Live2D sample mirror (not authoritative for GBP updates). |
| `https://bandori.top/` & `https://res.bandori.top/` | **DEAD** (TLS `UNEXPECTED_EOF_WHILE_READING`) | Do not use. |
| `https://assets.bestdori.com/`, `https://api.bandori.party/api/cards/`, `https://moenotes.moe/`, `https://haneoka.moe/`, `https://card.bandori.moe/` | **UNREACHABLE** (TLS `UNEXPECTED_EOF_WHILE_READING`) | Do not rely on these hostnames. |
| `https://github.com/d0zingcat/live2d-widget-models` | **`404`** | Dead link. |

*(Note: Unauthenticated `api.github.com` returned `403 rate limit exceeded` during probing; repo liveness was confirmed via `github.com` HTML HEAD returning `200`/`404`.)*

---

## 3. Byte-Level Format Proofs (Downloaded Samples)

All samples were downloaded to `C:\Users\21557\.gemini\antigravity\brain\932bdf0b-5f9c-4cfc-8b3c-f34f3b0f7442\scratch\research\assets\samples\`.

### 3.1 Live2D Format Proof: Cubism 2.1 (`.moc`) Across Every Era (2017–2026)

| Era / Band | Bundle | File | Bytes | First 16 Bytes (Hex) | ASCII Magic | Version Byte | `MOC3` Present? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Classic 2017 (PoPiPa) | `001_school_winter` | `kasumi_school_winter_t03.moc` | `708,971` | `6d 6f 63 0b 81 08 81 09 0f 4e 81 03 c1 f0 00 00` | `b'moc\x0b'` | `0x0B` (`11`) | **No** |
| MyGO!!!!! 2023 | `036_casual-2023` | `tomori_casual-2023.moc` | `749,082` | `6d 6f 63 0b 81 08 81 09 0f 41 81 03 c1 f0 00 00` | `b'moc\x0b'` | `0x0B` (`11`) | **No** |
| Ave Mujica 2023 | `337_casual-2023` | `uika_casual-2023.moc` | `884,023` | `6d 6f 63 0b 81 08 81 09 0f 41 81 03 c1 f0 00 00` | `b'moc\x0b'` | `0x0B` (`11`) | **No** |
| MyGO!!!!! Latest | `040_live_event_325_sr` | `taki_event325.moc` *(Range 0..31)* | `838,700` | `6d 6f 63 0b 81 08 81 09 0f 4e 81 03 c1 f0 00 00` | `b'moc\x0b'` | `0x0B` (`11`) | **No** |
| Late-2026 Event 350 | `035_live_event_350_ur` | `chu2_event350.moc` *(Range 0..31)* | `1,585,351` | `6d 6f 63 0b 81 08 81 09 0f 7c 81 03 c1 f0 00 00` | `b'moc\x0b'` | `0x0B` (`11`) | **No** |

**What Bestdori serves in `live2d/chara/{bundle}_rip/`:**
- **Ready-to-use extracted files** (NOT raw Unity binary AssetBundles). Even `live2d-chara-001_school_winter.bundle` inside `_rip` is a `1,371 B` UTF-8 JSON AssetBundle manifest (`{"Base":{"m_Name":"live2d/chara/001_school_winter","m_PreloadTable":[...],"m_Container":{...}}}`).
- **`.physics.json` (Cubism 2 format):** Root keys `"type":"Live2D Physics"` and `"physics_hair":[{label, setup:{length, regist, mass}, src:[...], targets:[...]}]`. Verified sizes: `917 B` (`001`), `589 B` (`036`), `489 B` (`337`).
- **`.exp.json` (Cubism 2 format):**
  ```json
  {
    "type":"Live2D Expression",
    "fade_in":500,
    "fade_out":500,
    "params":[
      {"id":"PARAM_EYE_R_OPEN","val":0.75,"calc":"mult"},
      {"id":"PARAM_EYELID_R","val":-0.3}, ...
    ]
  }
  ```
- **`.mtn` (Cubism 2 text motion format):** Plain text (`17,202 B` for `036_general/angry01.mtn`):
  ```text
  # Live2D Animator Motion Data
  $fps=30
  $fadein=1000
  $fadeout=1000
  $fadein:PARAM_EYE_R_OPEN=500
  ...
  PARAM_ANGLE_X=-4,-3.98,-3.91,...
  ```
- **Textures:** `1024×1024` 8-bit indexed PNG (`color_type=3`):
  - Classic `001_school_winter/texture_00.png`: `114,466 B` (single sheet in costume bundle).
  - MyGO `036_casual-2023`: **split across 2 bundles** — `036_general/texture_00.png` (`60,514 B`, base face/hair) + `036_casual-2023/texture_01.png` (`63,072 B`, outfit).
  - Ave Mujica `337_casual-2023` (Uika): **split** (`337_general/texture_00.png` + `337_casual-2023/texture_01.png`).
  - Ave Mujica `338_casual-2023` (Mutsumi): **both `texture_00.png` and `texture_01.png` in costume bundle!**
- **Motion/Expression Naming Inconsistency (MUST index per model!):**
  - `001_general` (`001_school_winter`) has `51` motions, `32` expressions (incl. `f01..f18`, **`idle01.exp.json`**).
  - `036_general` (`036_casual-2023`) has `45` motions, `30` expressions (**`idle.exp.json`** with no `01`!; `cry03.mtn` & `cry05.mtn` have no matching `.exp.json`!).
  - `337_general` (`337_casual-2023`) has `28` motions (incl. `mitore01`), `13` expressions (`idle01.exp.json`).
  - `035_live_event_350_ur` bundles **39 costume-specific `.mtn` overrides** right inside the costume folder (including `nf03_ingameV2.mtn`).
- **`buildData.asset` verbatim excerpt (`036_casual-2023`):**
  ```json
  {"Base":{"m_Name":"buildData",
    "model":{"bundleName":"live2d/chara/036_casual-2023","fileName":"tomori_casual-2023.moc.bytes"},
    "physics":{"bundleName":"live2d/chara/036_casual-2023","fileName":"tomori_casual-2023.physics.json"},
    "textures":[
      {"bundleName":"live2d/chara/036_general","fileName":"texture_00.png"},
      {"bundleName":"live2d/chara/036_casual-2023","fileName":"texture_01.png"}
    ],
    "transition":{"bundleName":"live2d/chara/036_general","fileName":"tomoriTransitionData.asset"},
    "motions":[{"bundleName":"live2d/chara/036_general","fileName":"angry01.mtn.bytes"}, ...],
    "expressions":[{"bundleName":"live2d/chara/036_general","fileName":"angry01.exp.json"}, ...],
    "praramGeneralA":{"enabled":0,"type":0,"duration":0},"paramLoop":{"enabled":0,"type":0,"duration":0}}}
  ```
  *(Note: Typo `"praramGeneralA"` is verbatim in Craft Egg's Unity serialization; `.bytes` suffix must be stripped on `model` and `motions[]` before building URLs.)*

### 3.2 Background Images (`bg/scenario{N}`)

| Sample | Bytes | Resolution | Aspect | Format | Visual Inspection |
| --- | --- | --- | --- | --- | --- |
| `bg/scenario0_rip/bg00001.png` | `332,625` | `1024×1024` | `1:1` | PNG-8 (`bd=8, ct=3`, non-interlaced) | Hanasakigawa classroom, **daytime** (cool light) |
| `bg/scenario0_rip/bg00002.png` | `356,390` | `1024×1024` | `1:1` | PNG-8 (`bd=8, ct=3`) | **Same** classroom, **evening/sunset** (warm golden light) |
| `bg/scenario0_rip/bg00003.png` | `410,934` | `1024×1024` | `1:1` | PNG-8 (`bd=8, ct=3`) | Hanasakigawa school gate, **daytime** |
| `bg/scenario100_rip/bg01000.png` | `452,829` | `1024×1024` | `1:1` | PNG-8 (`bd=8, ct=3`) | **LIVEHOUSE RiNG** exterior, daytime/warm |
| `bg/scenario391_rip/bg03910.png` | `189,381` | `1024×1024` | `1:1` | PNG-8 (`bd=8, ct=3`) | Latest JP BG *(Range header verified)* |
| `story/bg/background000_rip/StoryBackground331.png` | `41,563` | `256×256` | `1:1` | PNG-8 (`bd=8, ct=3`) | Thumbnail atlas asset *(Range header verified)* |

- **Naming convention:** Pure **5-digit sequential numeric IDs** (`bg00001`..`bg03910`). There are **no** `_day` / `_evening` / `_night` suffixes in filenames — lighting variants sit at adjacent IDs (`bg00001` = day, `bg00002` = evening), so BandoriTheater **must** maintain a tagged catalog (location + timeOfDay + mood + indoor/outdoor) generated offline (e.g. VLM-assisted pass over `256×256` `story/bg/*_s.png` thumbnails + official story context).
- **Anamorphic Square Texture Warning:** Visually inspecting `bg00001.png` (wall clock is a tall oval), `bg00003.png` (courtyard paver circles are narrow ellipses), and `bg01000.png` (`LIVEHOUSE RiNG` lettering is horizontally condensed) confirms GBP stores widescreen art squashed horizontally into `1024×1024` power-of-two textures. **BandoriTheater's renderer must calibrate horizontal un-squeeze (`displayScaleX` / target UV aspect — test `4:3` vs `16:9` against the clock & RiNG logo) before cropping/fitting to `1920×1080`.**

### 3.3 Audio Assets (BGM, SE, Voice) — Pure-Python Xing/MPEG Analysis

| Sample | Category | Bytes | Format | Sample Rate | Channels | Avg Bitrate | Duration (Xing) | Encoder / Tags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `sound/scenario/bgm/03_normal_rip/03_Normal.mp3` | Scenario BGM | `1,272,672` | MPEG1-L3 VBR | `32,000 Hz` | Joint Stereo | `211.8 kbps` | `48.060 s` (`1,335` fr) | `Xing` + `LAME3.99r`, no ID3 |
| `sound/scenario/bgm/00_muon_rip/00_Muon.mp3` | Scenario silence track | `40,752` | MPEG1-L3 VBR | `32,000 Hz` | Mono | `32.5 kbps` | `10.044 s` (`279` fr) | `Xing` + `LAME3.99r`, no ID3 |
| `sound/bgm001_rip/bgm001.mp3` *(Range 0..128 KB)* | Song BGM | `3,983,424` | MPEG1-L3 VBR | `48,000 Hz` | Joint Stereo | `265.5 kbps` | `120.024 s` (`5,001` fr) | `Xing` + `LAME3.99r`, no ID3 |
| `sound/se/animeremake_rip/SE_DOOR_BANG.mp3` | Sound Effect | `13,500` | MPEG1-L3 VBR | `32,000 Hz` | Mono | `83.3 kbps` | `1.296 s` (`36` fr) | `Xing` + `LAME3.99r`, no ID3 |
| `sound/voice/scenario/bandstory1_rip/band1-001-001.mp3` *(Range)* | Story Voice | `24,336` | MPEG1-L3 | `32,000 Hz` | Mono | — | — | `audio/mpeg` |

- **No Loop Metadata:** `SoundBundleBuildData.asset` (`322–325 B`) contains only CRI ADX2 metadata:
  ```json
  {"Base":{"m_Name":"SoundBundleBuildData","acfFile":"","acbFiles":[
    {"formatType":0,"bundleFileName":"00_Muon.acb.bytes","cueSheetName":"00_Muon","cacheFileName":"00_Muon.acb","spilitFileNum":0}
  ]}}
  ```
  No `loopStart`/`loopEnd` points survive Bestdori's MP3 transcode, and `0` scenario BGMs contain `"loop"` in their bundle key. BandoriTheater should treat scenario BGMs as whole-file crossfaded loops (optional RMS-tail trimming in Rust/FFmpeg) and normalize `32 kHz`/`48 kHz` → `48 kHz` stereo PCM during audio mixing.
- **Note `00_muon`:** Literal Japanese *muon* ("silence"), used in official scripts to stop BGM cleanly. Map semantic `"silence"` / `stopBgm` directly to `null` rather than playing `00_Muon.mp3`.

### 3.4 Official Scenario Scripts (`scenario/{category}/{bundle}_rip/*.asset`)

- Both `assets/cn/scenario/eventstory/event1_rip/Scenarioevent01-01.asset` (`83,040 B`) and `assets/jp/scenario/eventstory/event245_rip/Scenarioevent245-01.asset` (`78,342 B`) download cleanly as **UTF-8 JSON** despite the `.asset` extension and `application/octet-stream` MIME type.
- Top-level wrapper: `{"Base": { ... }}`. Keys in both 2017 CN and 2023+ JP: `m_Name`, `scenarioSceneId`, `storyType`, `appearCharacters`, `firstLayout`, `firstBgm`, `firstBackground`, `firstBackgroundBundleName`, `snippets`, `talkData`, `selectableData`, `layoutData`, `specialEffectData`, `soundData`, `needBundleNames`, `includeSoundDataBundleNames`.
- Example `soundData` ref (`event245`): `{"playMode": 0, "bgm": "", "se": "SE_WALK_NORMAL", "volume": 1, "seBundleName": "event163", "duration": 0}` — **SE lookup uses `(seBundleName, se)` → `/assets/{region}/sound/se/{seBundleName}_rip/{se}.mp3`!**
- *(Full directing schema & voice stats belong to `@story-research` in `05-bandori-official-story-grammar.md`.)*

---

## 4. BandoriTheater Asset Resolver & Catalog Architecture

### 4.1 Region Fallback Policy

```text
Default fallback chain:  ["cn", "jp", "en", "tw", "kr"]
```

- **Catalog/metadata/names:** Prefer `cn` (`index 3`) → `tw` (`index 2`) → `jp` (`index 0`) → `en` (`index 1`) → `kr` (`index 4`).
- **Live2D / BG / BGM / SE binary resolution:**
  1. Look up requested `bundleKey` in cached `assets_info_{region}.json` in order `cn → jp → en → tw → kr`.
  2. This gives CN-exclusive collabs (`bili_036_collabo_ur`, `356_*`) automatically **and** falls back cleanly to `jp` for the newest 1–2 years of JP-ahead events (`340` vs `323` events, `845` vs `807` songs, `394` vs `386` scenario BGMs).
  3. **Pin region per bundle** once resolved (don't mix `cn` `buildData.asset` with `jp` texture sheets); cross-bundle references (`036_general`) resolve via the same fallback starting from the costume's winning region.
  4. **Never rely on `kr` for MyGO!!!!! or Ave Mujica** (`0` entries).

### 4.2 Local Cache Layout (Immutable + Atomic)

Avoid `bestdori-live2d-downloader`'s human-readable folder names (`角色名/服装名`), which collide on duplicate translations and break cross-OS paths. Use **canonical ASCII bundle-ID paths**:

```text
<cacheDir>/
  manifests/
    api/
      bands_main_1.json
      bands_all_1.json
      characters_all_5.json
      costumes_all_5.json
      events_all_5.json
      songs_all_7.json
      meta.json                  # { fetchedAt, etag, lastModified } per URL
    explorer/
      assets_info_{cn,jp,en,tw,kr}.json
      listings/
        {region}/
          {encodedBundlePath}.json
    overrides/
      ave_mujica_supplement.json # IDs 337..341 -> bandId 46, CN/JP/EN names, colors, school
  catalog/
    characters.json              # AI-facing index (all 45: 40 main + 5 Ave Mujica)
    outfits.json                 # Visual/occasion tags + modelId + region
    backgrounds.json             # Tagged bg00001..bg03910 (location, time, mood, aspectCalib)
    bgm.json                     # Scenario BGMs (394) + Song BGMs (845) with mood/band tags
    se.json                      # Curated semantic SE index (seBundleName + se + description)
    models/{bundleKey}.json      # Exact per-model motions[], expressions[], textures[], runtime
  assets/
    live2d/
      chara/
        {bundleKey}/             # e.g. 036_casual-2023/ (immutable once fetched)
          buildData.asset
          {actualMocName}.moc    # keep original name (not hardcoded model.moc!)
          {actualPhysics}.physics.json
          texture_01.png
          *.mtn                  # only costume-local overrides, if any
          model.synthesized.json # generated Cubism 2 model.json referencing shared ../036_general/
          .complete.json         # { sha256, region, sizeBytes, verifiedAt }
        {id}_general/            # shared across all costumes of character {id} (deduplicated!)
          texture_00.png
          *.mtn
          *.exp.json
          .complete.json
    bg/
      scenario{N}/bg{ID:05d}.png
      thumb/bg{ID:05d}_s.png
    sound/
      scenario_bgm/{key}/{file}.mp3
      bgm/{bgmNNN}.mp3
      se/{seBundle}/{file}.mp3
      voice/{voiceBundle}/{voiceId}.mp3
    scenario/
      {region}/{category}/{bundle}/{file}.asset
```

**Why this beats per-costume duplication:** Storing `{id}_general/` once saves **~3–6 MB × N costumes** per character (for 19 Taki costumes or 100+ classic costumes, >90% disk savings) and lets the headless server cache-share `texture_00.png` and `.mtn` files in Chromium HTTP memory.

### 4.3 AI-Selection Catalog Schema (TypeScript)

```ts
export interface CharacterCatalogEntry {
  id: number;                        // 1..40, 337..341 (Ave Mujica), 601 (Misaki alt)
  bandId: number;                    // 1,2,3,4,5,18,21,45 (MyGO), 46 (Ave Mujica)
  bandName: { jp: string; cn: string; en: string };
  name: { jp: string; cn: string; en: string; displayCn: string };
  colorCode: string;                 // e.g. "#77BBDD"
  school?: string;                   // e.g. "羽丘女子学園"
  defaultOutfitKey: string;          // e.g. "036_school_winter-2023"
  generalBundleKey: string;          // e.g. "036_general"
  source: "bestdori_api" | "supplemental_override";
}

export interface OutfitCatalogEntry {
  bundleKey: string;                 // e.g. "036_casual-2023"
  characterId: number;
  region: "cn" | "jp" | "en" | "tw" | "kr";
  runtime: "cubism2" | "cubism4";    // always "cubism2" for GBP Bestdori
  names: { cn: string; tw?: string; jp?: string; en?: string };
  category: "school_winter" | "school_summer" | "casual" | "live" | "event" | "collab" | "special";
  season?: "spring" | "summer" | "autumn" | "winter" | "all";
  occasionTags: string[];            // e.g. ["日常", "放学后", "便服"]
  visualSummary: string;             // e.g. "浅灰针织开衫配深蓝百褶裙，创可贴"
  motions: string[];                 // exact stripped names from buildData.asset!
  expressions: string[];             // exact stripped names (handles idle vs idle01!)
  hasPhysics: boolean;
  mocFile: string;
}

export interface BackgroundCatalogEntry {
  bgId: string;                      // e.g. "bg01000"
  bundleKey: string;                 // e.g. "bg/scenario100"
  region: "cn" | "jp" | "en" | "tw" | "kr";
  locationGroup: string;             // e.g. "ring_exterior", "hanasakigawa_classroom"
  labelCn: string;                   // e.g. "LIVEHOUSE RiNG 门口"
  timeOfDay: "day" | "evening" | "night" | "indoor" | "abstract";
  indoor: boolean;
  moodTags: string[];                // e.g. ["日常", "音乐", "集结", "开朗"]
  recommendedForBands?: number[];    // e.g. [45]
  width: number;                     // 1024
  height: number;                    // 1024
  displayAspectRatio: number;        // calibrated un-squeeze ratio (e.g. 4/3 or 16/9)
  variantIds?: Partial<Record<"day" | "evening" | "night", string>>;
}

export interface BgmCatalogEntry {
  id: string;                        // e.g. "03_normal" or "bgm001"
  kind: "scenario" | "song";
  bundlePath: string;                // e.g. "sound/scenario/bgm/03_normal"
  fileName: string;                  // exact case-sensitive filename from explorer!
  region: "cn" | "jp" | "en" | "tw" | "kr";
  title: { cn?: string; jp?: string; en?: string };
  bandId?: number;
  durationSec: number;
  sampleRateHz: 32000 | 48000;
  moodTags: string[];                // e.g. ["日常", "温馨", "平稳"]
  intensity: 1 | 2 | 3 | 4 | 5;
  loopPolicy: "crossfade_loop" | "play_once";
}

export interface SeCatalogEntry {
  id: string;                        // e.g. "event163:SE_WALK_NORMAL"
  seBundleName: string;              // e.g. "event163"
  seName: string;                    // e.g. "SE_WALK_NORMAL"
  fileName: string;                  // e.g. "SE_WALK_NORMAL.mp3"
  region: "cn" | "jp" | "en" | "tw" | "kr";
  category: "door" | "footsteps" | "school" | "instrument" | "phone" | "crowd" | "ambient" | "ui";
  descriptionCn: string;             // e.g. "普通脚步声（室内外行走）"
  durationSec: number;
  ambientLoopable: boolean;
}
```

### 4.4 Polite Rate Limiting, Retries & Integrity Guardrails

| Guardrail | Recommended Setting | Rationale |
| --- | --- | --- |
| Concurrency | `maxConcurrent = 3` global (`maxPerModel = 2`) | Prevents hammering community-hosted Bestdori (vs `bestdori-live2d-downloader`'s 60!). |
| Token bucket / spacing | `minIntervalMs = 200` (5 req/s burst cap ≤ 6) | Keeps Cloudflare happy and stays respectful. |
| Retry / backoff | `maxRetries = 4`, exponential `500ms × 2^n + jitter(0..250ms)` on `429`, `500`, `502`, `503`, `504`, network reset. Honor `Retry-After`. | Transient CF/origin hiccups shouldn't abort renders. |
| Hard fail (no retry) | `404`, `403`, or `200 text/html` SPA fallback | Immediately fall back to next region in `cn→jp→en→tw→kr` or fail cleanly. |
| Circuit breaker | Open for `60s` after 5 consecutive `429`/`5xx`/`403` | Avoids escalating into IP bans / CF challenges (never bypass anti-bot gates!). |
| Conditional caching | Store `ETag` & `Last-Modified`; send `If-None-Match` / `If-Modified-Since` for API manifests (TTL: `24h` for catalogs, immutable for `_rip` asset bundles). | APIs return `max-age=60`, `_rip` assets return `max-age=14400`. |
| Content validation | Reject `text/html`; verify `.moc` starts with `b"moc\x0b"` (or `b"MOC3"`), `.png` with PNG magic, `.mp3` with `ID3`/MPEG sync, `.asset`/`.json` parses as valid JSON. | Guarantees corrupt/SPA files never enter cache. |
| Atomic writes | Write to `*.part`, validate bytes, `fs.rename` to final path, write `.complete.json`. | Safe under crashes and concurrent jobs. |
| Single-flight dedup | Coalesce in-flight downloads by `(region, bundlePath, fileName)` `Promise`. | Prevents duplicate fetches when 2 characters share a texture/SE or jobs overlap. |
| Offline-first render | Pre-warm & resolve all assets in a job *before* launching Chromium frame capture; serve exclusively from `http://127.0.0.1:<port>/assets/...`. | Deterministic, zero network flake mid-render, zero CORS issues. |

### 4.5 Cubism 2.1 vs 3/4/5 Runtime Recommendation for PixiJS

1. **Primary Runtime (MANDATORY for Bestdori GBP):** **Live2D Cubism 2.1**
   - Every GBP model verified from 2017 through late-2026 Event 350 — **including ALL MyGO!!!!! and ALL Ave Mujica models** — is Cubism 2.1 (`moc\x0b`, `0x0B`).
   - Recommended PixiJS integration: **`pixi-live2d-display/cubism2`** (or `RaSan147/pixi-live2d-display` / `pixi-live2d-display-lipsyncpatch` if targeting PixiJS v7 with built-in audio lip-sync) paired with **`live2d.min.js`** (Cubism 2.1 WebGL runtime, `Live2DModelWebGL`).
   - *Model manifest synthesis:* Build `model.synthesized.json` dynamically from `buildData.asset` with **relative paths across bundles** (e.g. `../036_general/texture_00.png` and `./texture_01.png`), **stripping `.bytes`** from `model` and `motions[]`, preserving costume-local `.mtn` overrides over `{id}_general/`, and verifying exact expression names (e.g., `idle` vs `idle01`).
   - *Headless performance note:* If WebGL2 performance matters under headless Chromium SwiftShader/GPU, expose our own draw hook to apply `bufferSubData` / state-batching optimizations and **fixed-step VirtualClock** physics/motion updates (avoid `requestAnimationFrame` wall-clock drift!).
   - *Lip-sync:* Drive Cubism 2 mouth parameter **`PARAM_MOUTH_OPEN_Y`** directly from the pre-mixed TTS/audio envelope WAV (deterministic per frame) rather than Web Audio `AnalyserNode` in real time.
2. **Optional Adapter Slot (Future-proofing):** **Cubism 3/4/5 (`.moc3`)**
   - Design a thin `Live2DModelAdapter` interface (`load`, `setMotion`, `setExpression`, `setMouthOpen`, `update(dtMs)`, `dispose`) that dispatches by magic bytes: `b"moc\x0b"` → Cubism 2.1 adapter, `b"MOC3"` → Cubism 4/5 adapter (`live2dcubismcore.min.js` + `pixi-live2d-display/cubism4`).
   - Only enable/bundle the Cubism 4/5 runtime when ingesting **non-GBP** assets (e.g. *BanG Dream! Our Notes* via `haneoka-gakuen` or custom user `.moc3` models).
3. **Licensing & Distribution Warning:**
   - **Live2D Cubism Core / `live2d.min.js`:** Proprietary Live2D Inc. SDK runtime — review Live2D SDK license terms before bundling or redistributing; consider letting operators supply runtime binaries via config path or documented fetch script.
   - **Game Assets (Bushiroad / Craft Egg / Bestdori):** Official BanG Dream! Live2D models, backgrounds, BGMs, SEs, voices, and stories are copyrighted third-party assets. **Never commit downloaded game assets into the BandoriTheater git repository**; keep them strictly in the runtime cache directory, and rate-limit Bestdori politely.

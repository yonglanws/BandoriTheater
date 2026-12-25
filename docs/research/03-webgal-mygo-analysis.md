# 03 — `webgal-mygo` UI, Stage & Presentation Reference Analysis

> **Research Scope**: Static source & binary asset inspection of `https://github.com/boomwwww/webgal-mygo` shallow-cloned to scratch (`ed73e55a87546cf0bc495a95061ccce2dafdf7cb`, tag `mygo3.2.1`, dated `2026-09-09`).  
> **Target Consumer**: BandoriTheater (`D:\Users\桌面\mzkbot\BandoriTheater`, branch `research/bandori-theater`).  
> **License Status**: Root & all subpackages are **MPL-2.0**; bundled template fonts are **SIL OFL 1.1** (except `OPPOSans-R.ttf`, which is proprietary). BandoriTheater should treat this document as a **clean-room visual/engineering specification** rather than copying MPL-2.0 source files verbatim.

---

## Executive Summary & Key Reality Checks

Before designing BandoriTheater around `boomwwww/webgal-mygo`, four verified facts from inspecting the actual repository must be front and center:

1. **It is a WebGAL 4.6.4 engine fork with a BanG Dream!-inspired skin — NOT an asset pack.** It bundles **zero** BanG Dream! / MyGO!!!!! characters, costumes, backgrounds, BGMs, SEs, voices, or Live2D models (`.moc`, `.moc3`, `.model.json`, `.model3.json`, `.mtn`, `.motion3.json`, `.exp3.json` count = **0**).
2. **It does NOT bundle any Live2D SDK.** `packages/webgal/public/lib/` does not exist; `index.html:499-515` attempts to load `lib/live2d.min.js` and `lib/live2dcubismcore.min.js` at runtime and documents in three languages that users must supply licensed SDK files themselves. Worse, `live2DCore.ts:65-66` requires **both** scripts (`live2d2dAvailable && live2d4Available`) before setting `Live2D.isAvailable = true`.
3. **Its UI template (`MyGO Theme v3.2.1`) IS an excellent, exact CSS reference for BanG Dream! GBP-style dialogue presentation** — including the translucent white rounded dialogue box with halftone dot watermark, hard-split diagonal pink nameplate pill with shooting-star SVG, double-outlined typography, bouncing star continue indicator, tilted double-pill choice ribbons, pink star-framed title buttons, and a collapsible white GBP-style top-right control bar (`BangBottomControlPanel`).
4. **Several authentic GBP ADV features are MISSING or incomplete in `webgal-mygo`** — notably: per-band/per-character nameplate colors (hardcoded `#ff3b72`/`#ff5081`), automatic speaker focus/dimming, location/chapter telop banners, screen vignette filters, a working `setFilter` command (stubbed out), and Live2D 5-slot positioning (upstream WebGAL added `left13/right13/left14/right14`, but `PixiController.ts` ignores them!).

---

## 1. Repository Architecture, Version & Upstream Diff

### 1.1 Metadata & Tech Stack

| Field | Value | Source |
| :--- | :--- | :--- |
| Repository | `https://github.com/boomwwww/webgal-mygo` | `git remote -v` |
| Inspected Commit | `ed73e55a87546cf0bc495a95061ccce2dafdf7cb` (`Merge pull request #29 from boomwwww/mygo-dev`) | `git log -n 1` |
| Commit Date / Tag | `2026-09-09 22:54:24 +0800` / `mygo3.2.1` | `git log`, `git tag` |
| Total Tracked Files | **506** (excluding `.git/`) | Full file walk |
| Base Engine Version | **WebGAL `4.6.4`** (`@webgal/base`, `webgal-engine`) | `package.json:2-3`, `packages/webgal/package.json:2-3` |
| MyGO Fork Version | **`3.2.1`** (`MyGO Theme v3.2.1`, `webgal-mygo.mygo`) | `packages/webgal/src/config/mygo.ts:2`, `public/webgal-engine.json:3-5`, `public/game/template/template.json:2-4` |
| Root License | **MPL-2.0** (also in `packages/parser`, `packages/server`, `packages/webgal`) | `LICENSE:1`, subpackage `package.json` |
| Package Manager / Node | `yarn@1.22.22`, Node `>=18` | `package.json:25-28` |

### 1.2 Directory Tree Overview

```text
webgal-mygo/ (506 files)
├── .github/workflows/           # deploy-demo-page, pr-check, release, release-beta
├── dev-docs/                    # Upstream WebGAL Chinese & Korean engine docs (4+4 md files)
├── packages/
│   ├── parser/                  # webgal-parser v4.6.3 (MPL-2.0, rollup + vitest)
│   ├── server/                  # WebGAL-Server v0.1.0 (express + open + prebuilt linux/macos/win binaries ~132 MB total)
│   ├── yukimi/                  # libwebgal-base.ykm + ykmc.exe (~3.4 MB)
│   └── webgal/                  # webgal-engine v4.6.4 + MyGO v3.2.1 customizations
│       ├── index.html           # Splash landing page + SW + Live2D SDK loader (no lib/ bundled)
│       ├── public/
│       │   ├── webgal-engine.json       # MyGO engine descriptor (schemaVersion 1.0.0)
│       │   ├── icons/                   # PWA icons (192/512/maskable/apple-touch/ico)
│       │   └── game/
│       │       ├── config.txt           # MyGO defaults (2560x1440, M_3_1_0, Legacy_Expression_Blend_Mode)
│       │       ├── flowchart.json       # Demo flowchart metadata
│       │       ├── userStyleSheet.css   # Empty (0 bytes)
│       │       ├── animation/           # 17 preset animation JSONs + animationTable.json
│       │       ├── background/          # 3 upstream demo WebP images
│       │       ├── bgm/                 # 1 upstream demo MP3 (s_Title.mp3)
│       │       ├── figure/              # 5 upstream demo WebP character sprites
│       │       ├── scene/               # 16 WebGAL demo/test .txt scripts
│       │       ├── vocal/               # 32 JP VOICEVOX + 25 EN MP3 + 23 CN float-WAV demos
│       │       └── template/            # ★ MyGO Theme v3.2.1 (SCSS overrides, SVGs, PNG, OFL font)
│       └── src/
│           ├── config/mygo.ts           # ★ version: '3.2.1'
│           ├── assets/{fonts,image,se,tex}/  # 3 TTF fonts, 5 UI SEs, 3 particle textures, title-icon.png
│           ├── Core/                    # live2DCore.ts, PixiController.ts, WebGALPixiContainer.ts, gameScripts/, Modules/
│           ├── Stage/                   # Stage.tsx, TextBox/{TextBox,IMSSTextbox,TextBoxFilm}, FullScreenPerform, AudioContainer
│           └── UI/                      # BottomControlPanel/BangBottom*, Backlog, Title, Menu, Extra, Flowchart, GlobalDialog
├── README.md (+ EN/FR/JP/KO)    # Top line notes "WebGAL_MyGO专版引擎"
└── releasenote.md               # Latest fix: figure update when only pos or Live2D bounds change
```

### 1.3 Core Frontend Dependencies (`packages/webgal/package.json`)

- **Rendering & Live2D**: `pixi.js ^6.3.0`, `pixi-filters ^4.2.0`, `pixi-live2d-display-webgal ^0.5.12`, `gifuct-js ^2.1.2`, `popmotion ^11.0.5`
- **UI & Styling**: `react ^17.0.2`, `react-dom ^17.0.2`, `@reduxjs/toolkit ^1.8.1`, `react-redux ^8.0.1`, `@emotion/css ^11.11.2`, `sass ^1.49.9`, `@icon-park/react ^1.4.2`, `modern-css-reset ^1.4.0`
- **Build & Tooling**: `vite ^5.4.21`, `typescript ^4.9.5`, `eslint ^9.39.5`, `prettier ^2.6.2`, `i18next ^22.4.15`, `localforage ^1.10.0`, `axios ^1.13.5`, `lodash ^4.17.23`

*(Note: WebGAL uses PixiJS v6, whereas modern Cubism 4/5 pipelines and BandoriTheater can target newer PixiJS versions; verify compatibility before assuming any plugin parity.)*

### 1.4 What `webgal-mygo` Customizes vs. Upstream WebGAL 4.6.4

| Customization | Exact Location | Summary |
| :--- | :--- | :--- |
| MyGO Engine Identity | `src/config/mygo.ts:1-3`, `public/webgal-engine.json:1-22`, `public/game/config.txt:1-15` | Version `3.2.1`, default `Stage_Width: 2560`, `Stage_Height: 1440`, `Auto_Rotate: true` |
| MyGO Theme v3.2.1 Template | `public/game/template/{template.json, Stage/TextBox/textbox.scss, Stage/Choose/choose.scss, UI/Title/title.scss, assets/*}` | GBP-inspired dialogue box, nameplate, halftone dots, shooting-star icon, choice ribbons, title buttons, `JiangChengYuanTi_500W.ttf` |
| GBP Control Panel | `src/UI/BottomControlPanel/{BangBottomControlPanel.tsx, bangBottomControlPanel.module.scss, BangBottom.tsx, bangBottom.module.scss}`, `src/App.tsx:106` | Toggleable via `enableBangControlPanel` (defaults `true` in `userDataReducer.ts:39`); collapsible top-right pill bar + floating version tag |
| Live2D Positioning Modes | `src/Core/live2DCore.ts:30-43`, `infoFetcher.ts:71-92`, `PixiController.ts:1634-1743` | Adds `M_2_3`, `M_2_4`, `M_3_0_0`, `M_3_1_0` (default) + `Legacy_Expression_Blend_Mode` (`true` in `config.txt:11`) |
| Multi-Model Live2D Formats | `PixiController.ts:576-740, 809-1009`, `syncPixiStageState.ts:284-288` | Adds `.jsonl` (`addJsonlFigure`, BandoriCraft aggregate model with `PARAM_IMPORT`) and `.wmdl` (`addWmdlFigure`, master + subModels with `offsetX/offsetY`) |
| Dynamic Stage Dimensions | `src/Core/webgalCore.ts:27-29`, `src/App.tsx:31-75`, `src/Core/util/constants.ts:1-8` | Replaces deprecated hardcoded `SCREEN_CONSTANTS` with configurable `Stage_Width`/`Stage_Height` + auto/locked screen rotation (`screenRotation`) |
| Figure Bounds Identity Check | `src/Core/gameScripts/changeFigure.ts:113-130`, `syncPixiStageState.ts:27-35` | Recreates Live2D figure cleanly if `overrideBounds` or `basePosition` changes even when URL stays identical |

*(Note: `loadStyleFiles()` in `templateLoader.ts:84-90` hardcodes only **3** overrideable template SCSS files: `title`, `textbox`, and `choose`. Backlog, Menu, Extra, Flowchart, Intro, and Control Panel are NOT loaded from `template/`.)*

---

## 2. Visual, UI & Typography Specification

### 2.1 Reference Coordinate System & Scaling Factors

`webgal-mygo` lays out its entire stage and DOM UI on a logical **`2560 × 1440` (16:9)** canvas (`config.txt:13-14`, `webgalCore.ts:28-29`), uniformly CSS-scaled via `Math.min(w / 2560, h / 1440)` in `App.tsx:55-63`.

- To convert `webgal-mygo` raw CSS px → **1920×1080**: multiply by **`0.75`**
- To convert `webgal-mygo` raw CSS px → **1280×720**: multiply by **`0.50`**
- **CRITICAL**: `.TextBox_main` ALSO applies `transform: scale(0.9)` (`textbox.scss:20`) with default `transform-origin: center center`! Both raw CSS px and effective visual px are listed below so there is zero ambiguity.

Z-index layering follows `dev-docs/界面层级划分.md:4-25` and actual SCSS (`stage.module.scss:73-79`, `TextBox/textbox.module.scss:6,20`, `bangBottomControlPanel.module.scss:10`, `choose.scss:9`, `backlog.module.scss:7`, `title.scss:5`, `fullScreenPerform.module.scss:12`):
- `z:1` Stage root (`MainStage_main`)
- `z:5` PixiJS canvas (`#pixiCanvas` — inside it: `bg=0`, `bgFx=1`, `figure=2`, `fgFx=3` at `PixiController.ts:183-190`)
- `z:6` TextBox container (`TextBox_Container`) & internal layers (`bg=2`, `main/name=3`)
- `z:8` Choice container (`#chooseContainer`; inner `.Choose_Main` uses `z:13`)
- `z:9` Control panel (`BangBottomControlPanel` / `BottomControlPanel`)
- `z:10` Backlog overlay
- `z:11` Full-screen video / `intro` overlay
- `z:12` Full-screen click interceptor
- `z:13` Title screen (`Title_main`)
- `z:14` Landing splash screen (`index.html:60`)
- `z:15` Version watermark (`bangBottomControlPanel.module.scss:145`)

---

### 2.2 Dialogue Box Geometry (`public/game/template/Stage/TextBox/textbox.scss`)

Because `IMSSTextbox.tsx:229-297` renders **two sibling `.TextBox_main` divs** — one background layer (`.TextBox_Background`, carrying `opacity: textboxOpacity / 100` and `data-waiting`) and one foreground content layer (`#textBoxMain`, carrying `fontFamily`, `data-auto`, miniAvatar, nameplate, and text) — opacity changes fade ONLY the box/nameplate background, keeping text crisp at full alpha!

| Property | Raw CSS (`2560×1440`) | Visual w/ `scale(0.9)` (`2560×1440`) | `% of W / H` | `1920×1080` Visual | `1280×720` Visual | Source |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Width (`left:120, right:120`) | `2320px` (max `2320px`) | `2088.0px` | `81.56% W` | `1566.0px` | `1044.0px` | `textbox.scss:4,10,24` |
| Left / Right Inset | `120px` | `236.0px` | `9.22% W` | `177.0px` | `118.0px` | Derived: `120 + (2320-2088)/2` |
| Height (`min/max-height`) | `330px` | `297.0px` | `20.63% H` | `222.8px` | `148.5px` | `textbox.scss:5-6` |
| Bottom Inset | `60px` | `76.5px` | `5.31% H` | `57.4px` | `38.3px` | `textbox.scss:9`, derived `60 + (330-297)/2` |
| Padding (`top/bot`, `left/right`) | `56px 64px` | `50.4px 57.6px` | `3.50% H` / `2.25% W` | `37.8px 43.2px` | `25.2px 28.8px` | `textbox.scss:13` |
| Border Radius | `48px` | `43.2px` | `3.00% H` | `32.4px` | `21.6px` | `textbox.scss:8` |
| Background Fill | `rgba(255, 255, 255, 0.80)` | same | — | same | same | `textbox.scss:68` |
| Border | `2px solid rgba(190, 190, 190, 0.80)` | `1.8px` | — | `1.35px` | `0.9px` | `textbox.scss:70` |
| Hard Drop Shadow | `0px 6px 0px rgba(190, 190, 190, 0.80)` | `0 5.4px 0` | — | `0 4.05px 0` | `0 2.7px 0` | `textbox.scss:69` |
| Body Text Fill (`outer`) | `rgb(80, 80, 80)` (`#505050`) | same | — | same | same | `textbox.scss:152` |
| Body Text Stroke (`inner`) | `2px rgb(255,255,255)` (**hidden!**) | — | — | — | — | `textbox.scss:164-166` |
| Body Font Size (`#root 25.6px * 240% !important`) | `61.44px` | `55.30px` | `3.84% H` | `41.47px` | `27.65px` | `index.scss:39,58`, `textbox.scss:262` |
| Body Line Height (`!important`) | `75px` | `67.50px` | `4.69% H` | `50.63px` | `33.75px` | `textbox.scss:260` |
| Letter Spacing | `normal` | normal | — | normal | normal | `textbox.scss:18` |

*(Note on inline override gotcha: `TextBox.tsx:31` computes `getTextSize()` = `155% / 205% / 230%`, and `IMSSTextbox.tsx:209-212` computes `line-height: 2.2em / 2em`, but `textbox.scss:260,262` forces `line-height: 75px !important` and `font-size: 240% !important`, so in MyGO Theme the dialogue font size is fixed regardless of user text-size setting! Meanwhile `readTextOuter` in base `textbox.module.scss:245-250` turns previously-read lines `#C0C0C0`, though `textbox.scss` does not override `.readTextOuter`.)*

**Decorative Elements inside Dialogue Box:**
1. **Halftone Dot Watermark** (`textbox.scss:73-86`, `assets/textbox-background.svg`):
   - SVG canvas `225 × 169` (`viewBox="0 0 225 169"`), 8 staggered rows of `#BEBEBE` circles (`r=7.5`, horizontal pitch `60`, row pitch `22`, staggered `+30` per row going diagonally up-right).
   - Placed `bottom: -5px; right: 8px`, size `6em × 6em` (`153.6×153.6px` raw at `em=25.6px`), `opacity: 0.4`, `transform: rotate(4deg)`, clipped by `.TextBox_Background { overflow: hidden }`.
2. **Continue Indicator (`waiting-icon`)** (`textbox.scss:89-139`, `assets/icon-pink.png`):
   - Visual inspection of `icon-pink.png` (`21×34px` RGBA PNG): a **hot-pink 5-pointed star** at bottom-left with a diagonal **hot-pink comet tail** pointing upper-right, surrounded by **soft pale-yellow/cream pixel sparkles/outline** (low-res raster — noticeably pixelated when scaled `3.2×`, so BandoriTheater should redraw this as a crisp SVG!).
   - Shown when `data-waiting='true'` (i.e., `!(isAuto || isFast) && WebGAL.gameplay.isWaiting`, polled every `50ms` in `IMSSTextbox.tsx:215-223`).
   - Positioned `right: 64px; bottom: 30px`, `width/height: 2em` (`51.2px`), `transform-origin: 70% 90%`, `scale(3.2)`, `drop-shadow(0 8px 1px rgba(120,120,120,0.7))`.
   - **1s infinite `@keyframes waiting-icon`**:
     - `0%`: `scale(3.2, 3.0) translateY(0) rotate(0deg)`, shadow `0 8px 1px rgba(120,120,120,0.7)`
     - `15%`: `scale(3.2, 3.2) translateY(-2px) rotate(0deg)`, shadow `0 6px 1px rgba(120,120,120,0.5)`
     - `30%`: `scale(3.2, 3.2) translateY(-4px) rotate(-20deg)`, shadow `2px 4px 1px rgba(120,120,120,0.4)`
     - `50%`: `scale(3.2, 3.2) translateY(-6px) rotate(20deg)`, shadow `-2px 2px 1px rgba(120,120,120,0.3)`
     - `60%`: `scale(3.2, 3.2) translateY(-5.5px) rotate(-10deg)`, shadow `1px 3px 1px rgba(120,120,120,0.35)`
     - `70%`: `scale(3.2, 3.2) translateY(-4px) rotate(0deg)`, shadow `0 5px 1px rgba(120,120,120,0.45)`
     - `100%`: `scale(3.2, 2.4) translateY(0) rotate(0deg)`, shadow `0 8px 1px rgba(120,120,120,0.7)` (squash!)
3. **`▶ AUTO` Badge** (`textbox.scss:27-64`):
   - Triggered by `data-auto='true'` (`isAuto || isFast`, `IMSSTextbox.tsx:249`).
   - Double pseudo-element (`content: '▶ AUTO'`), `right: 120px; bottom: 275px`, `font-size: 48px` (`43.2px` visual @1440p; `32.4px` @1080p; `21.6px` @720p), fill `#ff3b72`, outer stroke `14px #ffffff` (`z:-2`), inner stroke `1px #ff3b72` (`z:-1`).
   - Hard-step blink `auto-blink 1s infinite` (`0–49%: opacity 0`, `50–100%: opacity 1`).
4. **Typewriter Effect Note** (`textbox.scss:141-145, 276-284`):
   - Unlike base `textbox.module.scss:171-179` (`0 -> 1` opacity fade over `1000ms`), `webgal-mygo`'s `TextDelayShow` is overridden to `0%: opacity 1; 100%: opacity 1`! Characters pop in sharply after `animationDelay = index * textDelay` (with `textSpeed=30` default in `userDataReducer.ts:26`, `useTextDelay(30) = 3 + (100-30)*1.5 = 108ms/char` at `useTextOptions.ts:4-8`).
5. **MiniAvatar Slot** (`textbox.scss:218-234`):
   - Positioned above top-left of dialogue box: `450×450px` raw (`405×405px` visual), `bottom: 420px; left: 40px`, `border-radius: 0`, `drop-shadow(15px 0 3px rgba(0,0,0,0.5))`. (Not used by authentic GBP ADV mode, which uses Live2D stage figures directly.)

### 2.3 Nameplate Badge Geometry (`textbox.scss:179-216, 236-257`)

| Property | Raw CSS (`2560×1440`) | Visual w/ `scale(0.9)` (`2560×1440`) | `1920×1080` Visual | `1280×720` Visual | Source |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Position relative to Box | `left: -8px !important; top: -92px` | `left: -7.2px; top: -82.8px` (overlaps box top by `11.7px`) | `left: -5.4px; top: -62.1px` | `left: -3.6px; top: -41.4px` | `textbox.scss:185-186` |
| Height / Line Height | `105px` / `110px` | `94.5px` / `99.0px` | `70.9px` / `74.3px` | `47.3px` / `49.5px` | `textbox.scss:187-188` |
| Font Size (`275% !important`) | `70.4px` (overrides inline `200%`) | `63.36px` | `47.52px` | `31.68px` | `textbox.scss:192`, `IMSSTextbox.tsx:266,274` |
| Min / Max Width (`em = 70.4px`) | `10em`–`16em` (`704–1126.4px`) | `633.6–1013.8px` | `475.2–760.3px` | `316.8–506.9px` | `textbox.scss:182-183` |
| Padding | `0 120px 0 48px` | `0 108px 0 43.2px` | `0 81px 0 32.4px` | `0 54px 0 21.6px` | `textbox.scss:180-181` |
| Shape / Border | `border-radius: 9999px`; `5px solid #FFFFFF` | `4.5px` border | `3.38px` | `2.25px` | `textbox.scss:189,199` |
| Slant / Skew | **None** (`0deg` — flat pill, NOT skewed!) | — | — | — | `textbox.scss:179-216` |
| Background Gradient | `linear-gradient(135deg, #ff5081 20%, #ff3b72 20%)` | Hard diagonal 2-tone split (20% lighter pink top-left, 80% primary pink) | same | same | `textbox.scss:198` |
| Box Shadow | `none` | — | — | — | `textbox.scss:201` |
| Decorative Star (`::after`) | `textbox-meteor.svg`, `105×105px`, `bottom: -3px; right: -6px` | `94.5×94.5px` | `70.9×70.9px` | `47.3×47.3px` | `textbox.scss:203-215` |
| Text Fill (`outerName`) | `#FFFFFF` (`z:2`) | same | same | same | `textbox.scss:242-248` |
| Text Stroke (`innerName`) | `-webkit-text-stroke: 6px #ff3b72` (`z:1`) | `5.4px` | `4.05px` | `2.7px` | `textbox.scss:250-257` |

- **`textbox-meteor.svg`**: `210 × 200` viewBox, solid white (`rgba(255,255,255,1)`) rounded hollow 5-point star outline centered near `(68, 134)` plus 4 parallel diagonal speed lines (`stroke-width="14"`) trailing toward the upper-right.
- **Unused rule note**: `.nameContainer { left: 2em; top: -3.5em }` (`textbox.scss:236-240`) is not mounted by `IMSSTextbox.tsx`.
- **No Band / Character Accent Colors**: `webgal-mygo` hardcodes GBP's signature pink `#ff3b72` / `#ff5081` everywhere; it contains **no** lookup table for MyGO!!!!! (`#3388BB`), Poppin'Party (`#FF5522`), Roselia (`#3344AA`), etc. BandoriTheater should parameterize both nameplate fill stops and outer text stroke from official band/character color metadata (see doc `05`).

### 2.4 Font Stack & Bundled Font Verification

All 4 bundled TTF files were parsed directly (`name` + `cmap` format 4/12 tables) to verify metadata, Unicode coverage, and licensing:

| Exact Filename | Size | Family / Version / Designer | Total CP (CJK-U / ExtA / ExtB) | ASCII | Hira (50) | Kata (51) | SC (13) | TC (13) | JP (11) | Punct (14)* | License |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `public/game/template/assets/fonts/JiangChengYuanTi/JiangChengYuanTi_500W.ttf` | 14.91 MB | `JiangChengYuanTi 500W`, v3.6 (2021/10/22), LiuPeng | 24,518 (`20,945 / 202 / 428`) | 62/62 | **50/50** | **51/51** | 13/13 | 13/13 | 11/11 | **14/14** | **SIL OFL 1.1** (`SIL Open Font License 1.1.txt` bundled) |
| `src/assets/fonts/ResourceHanRoundedCN-Regular.ttf` | 14.66 MB | `Resource Han Rounded CN`, v0.990, Cyano Hao / Adobe | 30,887 (`20,976 / 6,582 / 53`) | 62/62 | **50/50** | **51/51** | 13/13 | 13/13 | 11/11 | **14/14** | **SIL OFL 1.1** (`LICENSE-ResourceHanRounded` bundled; Adobe RFN `'Source'`) |
| `src/assets/fonts/SourceHanSerifCN-Regular.ttf` | 13.01 MB | `Source Han Serif CN`, v1.00 (2017), Adobe | 30,847 (`20,971 / 6,582 / 49`) | 62/62 | **50/50** | **51/51** | 13/13 | 13/13 | 11/11 | **14/14** | **SIL OFL 1.1** (header verified; Adobe RFN `'Source'`) |
| `src/assets/fonts/OPPOSans-R.ttf` | 10.15 MB | `OPPOSans R`, v1.00, OPPO | 28,441 (`20,902 / 6,582 / 0`) | 62/62 | **0/50** ❌ | **0/51** ❌ | 13/13 | 13/13 | 11/11 | 11/14 (miss `・♪♥`) | **Proprietary** (`copyright (c) 2019 by OPPO. All rights reserved.`) — **no OFL** |

*\*Punctuation test set: `「」『』！？…―～・♪★☆♥`. SC/TC/JP test sets: `灯爱乐泽张长发过这为说门时`, `燈愛樂澤張長發過這為說門時`, `燈愛楽咲崎込戸辺櫻廣齋`.*

- **Runtime priority (`fontOptions.ts:4-37`, `templateLoader.ts:32-40`, `userDataReducer.ts:33`)**: `textboxFont: 0` defaults to the template font **`'江城圆体', serif`**, followed by `'资源圆体', serif`, `'思源宋体', serif`, and `'WebgalUI', serif` (`OPPOSans-R.ttf`).
- **Recommendation for BandoriTheater**: Ship **`JiangChengYuanTi_500W.ttf`** (or `ResourceHanRoundedCN-Regular.ttf` as rounded CJK fallback — both **SIL OFL 1.1** with 100% SC/TC/JP/Kana/symbol coverage) plus a proper Japanese rounded font (e.g. `M PLUS Rounded 1c` or `Noto Sans JP`/`Source Han` JP region if JP glyph shapes matter, since CN variants render Han unification glyphs with SC stroke forms). **Exclude `OPPOSans-R.ttf`** due to both proprietary license and zero Kana coverage.

### 2.5 HUD / Quick Control Buttons (`BangBottomControlPanel.tsx`)

| Button / Control | In `webgal-mygo` (`BangBottomControlPanel`) | In Upstream WebGAL (`BottomControlPanel`) | Authentic GBP In-Game ADV | Headless Video Mode |
| :--- | :---: | :---: | :---: | :---: |
| Collapsed Top-Right Menu Pill (`菜单`) | Yes (`320×140px`, `top:40 right:80`) | No (always bottom-right row) | Yes (compact top-right drawer button) | **Hide** (clean cinema frame) |
| Title / Home | Yes | Yes | Menu/Quit | **Hide** |
| Options / Settings | Yes | Yes | Menu | **Hide** |
| Auto (`▶ AUTO`) | Yes (plus blinking box badge!) | Yes | Yes (toggle pill top-right) | **Optional** (off by default in export; subtle badge only if user requests) |
| Fullscreen | Yes (if supported) | Yes | No | **Hide** |
| Fast Forward / Skip | Yes (`▶ AUTO` badge reused for fast too!) | Yes | Yes (Skip pill top-right) | **Hide** |
| Voice Replay | Yes | Yes | Yes (speaker icon on box) | **Hide** |
| Backlog / Log | Yes | Yes | Yes (Log pill top-right) | **Hide** |
| Flowchart | Conditional (`Enable_flowchart`) | Conditional | No | **Hide** |
| Quick Save / Quick Load / Save / Load | Yes (small `70×90px` tiles w/ `900×230` hover preview) | Yes | No | **Hide** |
| Hide / Show Textbox | Yes | Yes | Yes (eye icon) | **Hide** (use script directive instead) |
| Control Bar Lock/Unlock | Yes (`Lock`/`Unlock`) | Yes | No | **Hide** |
| Floating Version Watermark (`WebGAL MyGO Engine v3.2.1`) | Yes (`right:100 top:200`, `opacity:0.75`, click toggles) | No | No | **Hide** |

**`BangBottomControlPanel` Visual Tokens (`bangBottomControlPanel.module.scss:1-158`, `bangBottom.module.scss:1-19`)**:
- Outer pill frame: `top: 40px; right: 80px; height: 140px`, `width: 320px` (collapsed) / `2200px` (expanded), `transition: width 0.25s`, `border: 5px solid #FFFFFF`, `border-radius: 25px`, `background: transparent`.
- Inner bar: `height: 120px; margin: 5px; border-radius: 20px; background: rgba(255,255,255,0.8)`.
- Button tile (`BangBottom`): outer `#FFFFFF`, `border-radius: 20px`; inner `#F2F2F2`, `margin: 4px`, asymmetric **`border-radius: 20px 20px 30px 20px`** (extra-rounded bottom-right corner — classic GBP touch!), standard `140×90px` (`fontSize: 28px`), compact `70×90px` (`fontSize: 16px`), icon/label `#444` (active: `red`).

### 2.6 Choice Boxes, Backlog, Title, Intro & Letterbox

1. **Choice Boxes (`public/game/template/Stage/Choose/choose.scss:1-106`, `choose/index.tsx:120-152`)**:
   - Centered column stack, `row-gap: 2em` (`51.2px`), transparent backdrop (`background: transparent`).
   - Outer pink ribbon (`.Choose_item_outer`): `min-width: 60%`, `height: 136px` (`102px` @1080p, `68px` @720p), `border-radius: 9999px`, `padding: 0 72px`, `background: rgba(255, 59, 114, 0.9)`, **`transform: rotate(-1deg)`**, `box-shadow: 0 10px 10px rgba(0,0,0,0.3)`.
   - Inner white pill (`.Choose_item`): `min-width: 100%`, `height: 100px` (`75px` @1080p, `50px` @720p), `border-radius: 9999px`, `background: rgba(255,255,255,0.95)`, `box-shadow: 0 8px 0 rgba(0,0,0,0.2)`, `color: rgb(80,80,80)`, `font-size: 200%` (`51.2px` raw @1440p; `38.4px` @1080p; `25.6px` @720p), **`transform: rotate(1deg)`** (cancels parent `-1deg` so label stays **net `0deg` horizontal** inside the tilted pink backing!).
   - Decorative halftone SVG: `choose-background.svg` (`345×169`, same `#BEBEBE` dot pattern as textbox), `4.5em × 4.5em`, `bottom: -8px; right: -2px`, `opacity: 0.3`, `rotate(5deg)`.
   - Entry animation: `fadeInRight 350ms ease forwards` (`opacity 0→1`, `translateX(300px) → 0 rotate(-1deg)`). Exit keyframe `fadeOutLeft` defined (`translateX(-200px)`) though not triggered on unmount.
   - *(Disabled state `.Choose_item_disabled` still uses upstream rectangular `border-radius: 4px`, `#8E354A` — unstyled leftover.)*
2. **Backlog (`src/UI/Backlog/backlog.module.scss:1-221`)** — *upstream WebGAL, NOT GBP-themed*:
   - Fullscreen overlay `rgba(0,0,0,0.7)`, `0.7s ease-out` fade in/out.
   - Header: `font-family: "思源宋体"`, `font-size: 360%`, gradient `#FFFFFF → #A5D4E4` (`150deg`).
   - Items: `font-family: "资源圆体"`, `font-size: 165%`, `column-reverse` scroll, `0.5s ease-out` 3D tilt-in (`scale(1.05) translate(-15px,10px) rotateX(-5deg) rotateY(-5deg)` → flat).
3. **Title Screen (`public/game/template/UI/Title/title.scss:1-120`)**:
   - Left-aligned column (`padding-left: 16rem`, `gap: 4rem`).
   - Pill buttons: `border-radius: 999px`, `background: #ff3b72`, outer white ring `box-shadow: 0 0 0 4px #fff`, left/right inline SVG 5-point **yellow stars `#ffee55`** (`32×32px`), text `'江城圆体'` `200%` `#ffffff` with **triple-layer stroke** (`::before` `20px #fff`, `::after` `12px #ff3b72`, foreground `#fff`). Disabled state: `#505050` bg + `#a3a3a3` stars & inner stroke.
4. **Intro / Full-Screen Text Cards (`src/Core/gameScripts/intro.tsx:1-195`, `fullScreenPerform.module.scss:1-125`)**:
   - **No GBP location/telop banner exists in `webgal-mygo`.** `intro` only renders a fullscreen card (`fontSize`: small `280%`, medium `350%`, large `420%`, default bg `rgba(0,0,0,1)`, font `"资源圆体"`, `padding: 3em 4em`, default `delayTime: 1500ms` per `|`-delimited line, `endWait: 1000ms`).
   - CSS animations: `fadeIn` (`1.5s ease-out`), `slideIn` (`1.5s`, `translateX(-100%→0)`), `typingEffect` (`1.5s` + `1s` cursor blink), `pixelateEffect` (`3s`, blur `5px` peak at 50%), `revealAnimation` (`3s`, `clip-path` wipe left→right).
5. **Film / Letterbox Mode (`src/Stage/TextBox/textboxFilm.module.scss:1-91`)**:
   - Solid `black` bottom bar (`height: 12%`), italic `"资源圆体"`, centered white text (`0.7s` fade in).

### 2.7 Transitions, Filters, Vignette & Ambient Effects

- **Default Transition Durations (`src/Core/constants.ts:7-10`)**:
  - `DEFAULT_FIG_IN_DURATION = 300ms`, `DEFAULT_FIG_OUT_DURATION = 450ms`
  - `DEFAULT_BG_IN_DURATION = 1000ms`, `DEFAULT_BG_OUT_DURATION = 1500ms`
  - Blurred backdrop (`#ebg`, `filter: blur(50px)` in `index.html:32-44`) crossfades via Web Animations API (`setEbg.ts:6-23`, exit easing `cubic-bezier(0.5, 0, 0.75, 0)` at `syncPixiStageState.ts:110`).
- **`setFilter` Command is a NO-OP Stub!** (`src/Core/gameScripts/setFilter.ts:1-10` literally returns `createNonePerform()`). All visual filters instead run as animatable properties on `WebGALPixiContainer` (`src/Core/controller/stage/pixi/WebGALPixiContainer.ts:36-237`):
  - Filter stack order (`FilterPriority`): `ReflectionFilm` → `RadiusAlpha` → `ShockWave` → `Blur` → `RgbFilm` → `DotFilm` → `GlitchFilm` → `OldFilm` → `Bloom` (`AdvancedBloomFilter`) → `GodrayFilm` → `Bevel` (custom GLSL screen/multiply rim light, `shaders/BevelFilter.ts`) → `Adjustment` (`brightness`, `contrast`, `saturation`, `gamma`, `colorRed/Green/Blue`).
  - **No Vignette Filter**: `webgal-mygo` has **no** built-in dark-edge vignette shader. The closest custom shader is `RadiusAlphaFilter` (`shaders/RadiusAlphaFilter.ts:18-35`, hardcoded `16.0/9.0` aspect, `smoothstep(radius, radius+0.05, dist)`), which masks to **transparent** (used for `shockwaveIn` circular reveal), not darkened vignette edges.
  - Note hardcoded `ShockwaveFilter([1280, 720])` center (`WebGALPixiContainer.ts:91`) — matches the center of `2560×1440`! If BandoriTheater uses a `1920×1080` or `1280×720` stage, shockwave center must be parameterized dynamically.
- **Preset Animations (`public/game/animation/*.json`, 17 total)**:
  - Entrances/Exits: `enter` (`alpha 0→1`, `300ms`), `exit` (`alpha 1→0`, `300ms`), `enter-from-left`/`enter-from-right` (`±50px`, `blur 5→0`, `alpha 0→1`, `500ms`), `enter-from-bottom` (`y +50→0`, `blur 5→0`, `500ms`)
  - Motion/FX: `shake` (`x: 0 → -100 [250ms] → +100 [500ms] → 0 [250ms]`, total `1000ms`), `move-front-and-back` (`scale 1 → 1.15 [500ms] → 1 [500ms]`), `blur` (`0→5`, `300ms`), `shockwaveIn` (`time 0→3.05`, `radiusAlpha 0→1.05`, `2000ms`), `shockwaveOut` (`time 0→3`, `2000ms`)
  - Film toggles (0ms instant boolean): `oldFilm`, `dotFilm`, `reflectionFilm`, `glitchFilm`, `rgbFilm`, `godrayFilm`, `removeFilm`.
- **Ambient Pixi Particle Performs** (`src/Core/gameScripts/pixi/performs/`): `cherryBlossoms.ts`, `rain.ts`, `snow.ts` (also `heavySnow` alias in `demo_performs.txt`).

---

## 3. Live2D Stage Layout & Runtime Behavior

### 3.1 Cubism Format & Model Support

- **Bundled Live2D models**: **NONE** (`0` `.moc`, `.moc3`, `.model.json`, `.model3.json`, `.mtn`, `.motion3.json`, `.exp3.json` files anywhere in the repo). Only a commented-out reference to `hiyori/hiyori_pro_t11.model3.json` exists in `demo_zh_cn.txt:62` and `demo_ja.txt:48`.
- **Runtime support**: Dual Cubism **2 (`.moc` / `.model.json`) AND 4 (`.moc3` / `.model3.json`)** via `pixi-live2d-display-webgal ^0.5.12`, proven by `setModelMouthY` writing **both** Cubism 2 and Cubism 4 mouth parameter IDs (`PixiController.ts:1348-1352`):
  - Cubism 2: `coreModel.setParamFloat('PARAM_MOUTH_OPEN_Y', paramY)`
  - Cubism 4: `coreModel.setParameterValueById('ParamMouthOpenY', paramY)`
- **Three Live2D loader extensions** (`syncPixiStageState.ts:284-288`):
  - `.json`: standard single model (`addLive2dFigure`, `PixiController.ts:1021`)
  - `.wmdl`: custom JSON manifest with `modelRelativePath` + `subModels[{ modelRelativePath, offsetX, offsetY }]` (`addWmdlFigure`, `PixiController.ts:809`)
  - `.jsonl`: BandoriCraft multi-layer aggregate model (`addJsonlFigure`, `PixiController.ts:576`), supports per-line `{ path, id, x, y, xscale, yscale }` and summary `PARAM_IMPORT` parameter (`PixiController.ts:622-626, 703-707`).

### 3.2 All 4 Positioning Modes (`PixiController.ts:1634-1743`)

Base fit scale is `base = Math.min(stageWidth / origW, stageHeight / origH)`, `childContainer.anchor.set(0.5)`. Non-Live2D images always force `M_2_4`.

| Mode (`Positioning_Type`) | Legacy Alias | Live2D Scale Multiplier | `child.position` | `container.baseX` (`left / center / right`) | `container.baseY` | JSONL Behavior |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- |
| **`M_2_3`** | `W_4_5_12` | `base * 1.50` | `(W/2 + xOff, H/1.2 + yOff)` | *Unset* (relies on child `W/2`) | *Unset* | Uses `M_2_3` |
| **`M_2_4`** | `W_4_5_13`, `M_2_5` | `base * 1.00` | `(xOff, H/2 + yOff)` | `targetW/2` / `W/2` / `W - targetW/2` | `H/2 + max(0, H - targetH)/2` | Uses `M_2_4` |
| **`M_3_0_0`** | `BC_1_0_0` | `base * 1.25` | `(xOff, H/1.8 + yOff)` | `W/2 - 430` / `W/2` / `W/2 + 430` | `H/2 + max(0, H - targetH)/2` | **Falls back to `M_2_4`** |
| **`M_3_1_0`** *(default)* | — | `base * 1.25` | `(xOff, H/1.8 + yOff)` | `W/2 - 430` / `W/2` / `W/2 + 430` | `H/2 + max(0, H - targetH)/2` | Uses `M_3_1_0` |

**Slot Offset Ratios for `M_3_1_0` (normalized from `2560 × 1440`):**
- `left`: `W/2 - 430px` = **`33.20% W`** (`637.5px` @1080p, `425.0px` @720p)
- `center`: `W/2` = **`50.00% W`** (`960.0px` @1080p, `640.0px` @720p)
- `right`: `W/2 + 430px` = **`66.80% W`** (`1282.5px` @1080p, `855.0px` @720p)
- Vertical anchor (`H/1.8`): **`55.56% H`** (`600.0px` @1080p, `400.0px` @720p)

> [!WARNING]
> **Real Bug / Limitation Found in `webgal-mygo`**: `stageInterface.ts:103` declares **7 slots** (`['center', 'left', 'right', 'left13', 'right13', 'left14', 'right14']`) and `getFigureBaseX()` (`stageInterface.ts:122-137`) computes `W/3`, `2W/3`, `W/4`, `3W/4`. Although `PixiController.ts:2` imports `getFigureBaseX`, `setContainerInitialPosition` (`PixiController.ts:1691-1734`) **never calls it** and only handles `center`/`left`/`right`! Only `spine.ts:165` uses `getFigureBaseX`. There is **no** 5-slot GBP stage formation implemented for Live2D in `webgal-mygo`.

### 3.3 Speaker Focus, Expressions, Motions, Blink & Lip-Sync

- **Speaker Highlight / Dimming**: **NOT automatically implemented.** `say.ts` does not dim non-speakers or elevate speaker `zIndex`. Manual `brightness` (via `AdjustmentFilter`) is available on `WebGALPixiContainer` (`brightness`, default `1.0`), so BandoriTheater should implement automatic active-speaker highlight / non-speaker dimming (e.g., `brightness: 0.72`–`0.80` + subtle `zIndex` bump) natively.
- **Expression Blend Mode**: `config.txt:11` sets `Legacy_Expression_Blend_Mode: true` (`Live2D.Config.legacyExpressionBlendMode`), critical for older GBP `.moc` / `.exp.json` additive/multiply expression fidelity.
- **Motions & Expressions**: Played via `model.motion(motionName, 0, 3)` (priority `3`, forcing immediate override after `stopAllMotions()`) and `model.expression(expressionName)` (`PixiController.ts:1166-1182`).
- **Auto-Blink Default Quirk**: `baseBlinkParam` (`src/Core/live2DCore.ts:10-16`) sets **`blinkInterval: 24 * 60 * 60 * 1000` (24 hours!)**, effectively **disabling auto-blink** unless scripts explicitly pass `-blink={...}` (`closingDuration: 100ms`, `closedDuration: 50ms`, `openingDuration: 150ms`). In headless video rendering, BandoriTheater should drive deterministic blinks from `VirtualClock` instead!
- **Lip-Sync**:
  - Audio-driven (`vocalAnimation.ts:85-136`): Web Audio `AnalyserNode` averages **low/mid 25% of FFT bins** (`usedBins = max(8, bufferLength/4)`), applies dynamic peak AGC (`max = max(level, max * 0.985, 15)`), noise gate `<= 4`, one-pole smoothing (`ATTACK = 0.55`, `RELEASE = 0.30`), maps `[0,1] → [50,100]` → `setModelMouthY`, and re-applies in `beforeModelUpdate` (`PixiController.ts:939-945, 1135-1141`) so motions cannot overwrite the mouth.
  - Fallback synthetic flap (`say.ts:15-43`): sine-eased cycle with random `250–350ms` period. *(BandoriTheater should prefer deterministic pre-computed PCM RMS envelopes from its audio mixer rather than live `AnalyserNode` or `Math.random()`.)*

---

## 4. Bundled Asset Inventory (`webgal-mygo`)

Every media asset in `webgal-mygo` is an **upstream WebGAL demo asset**, NOT BanG Dream!/MyGO!!!!! content.

| Category | Path | Count | Format / Specs | Resolution / Duration | License / Origin Note |
| :--- | :--- | :---: | :--- | :--- | :--- |
| Backgrounds | `public/game/background/` | 3 | WebP (RGB) | `bg.webp` (`2816×1536`, 962 KB), `WebGAL_New_Enter_Image.webp` (`2742×1536`, 450 KB), `WebGalEnter.webp` (`1920×1080`, 12 KB) | AI-generated demo art (`demo_zh_cn.txt:55`, `demo_ja.txt:3`) |
| Figures | `public/game/figure/` | 5 | WebP (RGBA) | `stand/open_mouth/thinking.webp` (`1536×2742`), `stand2.webp` (`750×1334`), `miniavatar.webp` (`1250×1251`) | AI-generated demo art (not Bandori) |
| Live2D Models | *(none)* | **0** | — | — | None bundled (SDK also omitted) |
| MyGO Theme Assets | `public/game/template/assets/` | 4 + 1 font | 3 SVG + 1 PNG + 1 TTF | `textbox-background.svg` (`225×169`), `choose-background.svg` (`345×169`), `textbox-meteor.svg` (`210×200`), `icon-pink.png` (`21×34` RGBA) | Repo MPL-2.0; redraw `icon-pink.png` cleanly as SVG |
| Particle Textures | `src/assets/tex/` | 3 | WebP / PNG (RGBA) | `cherryBlossoms.webp` (`529×678`), `rain.png` (`640×640`), `snow.png` (`1280×128`) | Upstream WebGAL |
| App / Title Icons | `public/icons/`, `src/assets/image/` | 7 | PNG / ICO (RGBA) | `180/192/512px` icons, `title-icon.png` (`21×34`) | Upstream WebGAL |
| BGM | `public/game/bgm/s_Title.mp3` | 1 | MP3 stereo, 44.1 kHz, 320 kbps | `90.07s` (3.60 MB) | Upstream WebGAL demo track |
| UI SE | `src/assets/se/` | 5 | MP3 stereo (`22.05` / `48 kHz`) | `click.mp3` (`0.21s`), `mouse-enter.mp3` (`0.21s`), `switch-1.mp3` (`0.46s`), `page-flip-1.mp3` (`0.65s`), `dialog.mp3` (`1.85s`) | **CC0 / Public Domain** (`src/assets/se/license.txt`) |
| JP Demo Vocals | `public/game/vocal/001..032_*.wav` | 32 | PCM16 WAV mono, 24 kHz | `1.01s–11.61s` (`205.9s` total) | `VOICEVOX:小夜/SAYO` (`demo_ja.txt:4`) |
| EN Demo Vocals | `public/game/vocal/e001..e025_*.mp3` | 25 | MP3 | `1.55s–10.22s` (`133.2s` total) | Upstream WebGAL English demo TTS |
| CN Demo Vocals | `public/game/vocal/v1..v23.wav` | 23 | **IEEE Float32 WAV** (`tag=3`), mono, 22.05 kHz | `2.66s–14.48s` (`180.4s` total) | Upstream WebGAL Chinese demo TTS |
| Scene Scripts | `public/game/scene/*.txt` | 16 | WebGAL script | `1–71` lines each (`demo_zh_cn.txt`: 71 lines, `demo_ja.txt`: 60, `demo_en.txt`: 49, `demo_animation.txt`: 19) | Engine feature demos, **not** Bandori stories |

---

## 5. Clean-Room Design Tokens & BandoriTheater Implementation Spec

### 5.1 Design Tokens (JSON / CSS Reference)

All pixel values below are derived from `webgal-mygo`'s effective visual geometry (including the `0.9` scale factor on `.TextBox_main`).

```json
{
  "stage": {
    "refWidth": 2560,
    "refHeight": 1440,
    "aspect": "16:9",
    "scale1080p": 0.75,
    "scale720p": 0.50
  },
  "colors": {
    "brandPinkPrimary": "#FF3B72",
    "brandPinkHighlight": "#FF5081",
    "starYellow": "#FFEE55",
    "boxSurface": "rgba(255, 255, 255, 0.80)",
    "boxBorder": "rgba(190, 190, 190, 0.80)",
    "boxHardShadow": "rgba(190, 190, 190, 0.80)",
    "halftoneDot": "#BEBEBE",
    "dialogueText": "#505050",
    "nameplateText": "#FFFFFF",
    "choiceOuterBg": "rgba(255, 59, 114, 0.90)",
    "choiceInnerBg": "rgba(255, 255, 255, 0.95)",
    "choiceInnerShadow": "rgba(0, 0, 0, 0.20)",
    "choiceOuterShadow": "rgba(0, 0, 0, 0.30)",
    "controlBarBg": "rgba(255, 255, 255, 0.80)",
    "controlTileBg": "#F2F2F2",
    "controlText": "#444444"
  },
  "dialogueBox": {
    "widthRatio": 0.815625,
    "heightRatio": 0.20625,
    "bottomInsetRatio": 0.053125,
    "radiusRatioOfH": 0.03,
    "px1920x1080": { "w": 1566, "h": 223, "x": 177, "bottom": 57, "radius": 32, "padY": 38, "padX": 43, "border": 1.5, "shadowY": 4, "fontSize": 41, "lineHeight": 51 },
    "px1280x720":  { "w": 1044, "h": 149, "x": 118, "bottom": 38, "radius": 22, "padY": 25, "padX": 29, "border": 1.0, "shadowY": 3, "fontSize": 28, "lineHeight": 34 }
  },
  "nameplate": {
    "skewDeg": 0,
    "gradientAngleDeg": 135,
    "gradientSplitPct": 20,
    "px1920x1080": { "h": 71, "minW": 475, "maxW": 760, "offsetX": -5, "offsetTop": -62, "border": 3.5, "padLeft": 32, "padRight": 81, "fontSize": 48, "textStroke": 4 },
    "px1280x720":  { "h": 47, "minW": 317, "maxW": 507, "offsetX": -4, "offsetTop": -41, "border": 2.25, "padLeft": 22, "padRight": 54, "fontSize": 32, "textStroke": 2.7 }
  },
  "choiceRibbon": {
    "outerRotateDeg": -1,
    "innerCounterRotateDeg": 1,
    "px1920x1080": { "outerH": 102, "innerH": 75, "padX": 54, "fontSize": 38, "enterSlideX": 225 },
    "px1280x720":  { "outerH": 68, "innerH": 50, "padX": 36, "fontSize": 26, "enterSlideX": 150 }
  },
  "live2dSlotsM310": {
    "scaleMultiplier": 1.25,
    "childAnchorYRatio": 0.5556,
    "slot3": { "left": 0.332, "center": 0.5, "right": 0.668 }
  },
  "timingsMs": {
    "figEnter": 300,
    "figExit": 450,
    "bgEnter": 1000,
    "bgExit": 1500,
    "choiceEnter": 350,
    "choiceEasing": "ease",
    "waitingIconCycle": 1000,
    "autoBadgeBlinkCycle": 1000,
    "shakeTotal": 1000,
    "bgExitEasing": "cubic-bezier(0.5, 0, 0.75, 0)",
    "typewriterDefaultMsPerChar": 108
  }
}
```

### 5.2 Clean-Room Architecture Recommendations for BandoriTheater

1. **Render UI as Deterministic PixiJS / Canvas2D Overlay Driven by `VirtualClock` (NOT CSS `@keyframes`)**:
   - Compute typewriter char count, waiting-star bounce/rotation phase (`t % 1000ms`), and choice slide-in progress (`cubic-bezier` / `ease` over `350ms`) purely as pure functions of `clock.nowMs` so frame-stepped headless video capture is 100% deterministic.
   - Replace `icon-pink.png` (21×34 blurry raster) with a crisp **parametric vector SVG/Path** 5-point shooting star + sparkles.
   - Parameterize the **halftone dot grid** (`#BEBEBE`, staggered `r`/`pitch`, `alpha 0.4`, `4deg` rotation) procedurally onto an offscreen canvas pattern or PixiJS `Graphics`/`Sprite`.
2. **Extend Beyond `webgal-mygo` for Authentic GBP Fidelity**:
   - **Per-band / per-character nameplate theme**: keep the `135deg 20%/80%` hard diagonal pill + `5px` white border + shooting-star motif, but swap `#FF5081`/`#FF3B72` + stroke color dynamically per speaker band/character (e.g., MyGO!!!!! sky-blue, Roselia indigo, Poppin'Party coral, etc. — exact hex table in doc `05`).
   - **5-slot Live2D staging**: replace `webgal-mygo`'s broken 3-slot/7-slot hybrid with true GBP 5-slot layout (`Left / LeftInside / Center / RightInside / Right`) plus automatic **non-speaker dimming** (`brightness ~0.75–0.80`) and **active-speaker z-order lift**.
   - **Telop / Location Banner**: `webgal-mygo` lacks one; design a slim GBP-authentic top-left/centered location/time slide-in banner (`~400ms` in, `2.0–2.5s` hold, `400ms` out).
   - **Vignette & Real Filter Pipeline**: implement `vignette` + `sepia` + `grayscale` + `flash` + `fade` directly in PixiJS shaders/UBO postfx (do NOT imitate `setFilter.ts` stub or `RadiusAlphaFilter` hardcoded `16/9` alpha mask).
   - **Headless Cinema Defaults**: hide `BangBottomControlPanel`, version watermark, save/load/flowchart buttons, and `▶ AUTO` badge during export. Keep minimal `AUTO`/log pill toggles strictly for optional interactive preview builds.
   - **Live2D Runtime Guardrails**: read `Legacy_Expression_Blend_Mode` compatibility carefully when loading older Cubism 2 `.moc` GBP assets; never gate Cubism 4 availability on Cubism 2 loading (fix `webgal-mygo`'s `&&` requirement in `live2DCore.ts:66`); prefer deterministic PCM RMS lip-sync and `VirtualClock`-driven blink scheduling over `setInterval`/`Math.random()`.
3. **Typography & Licensing Checklist**:
   - Bundle **`JiangChengYuanTi_500W.ttf`** (`SIL OFL 1.1`, keep full license text in repo) for crisp rounded SC/TC/JP/symbol rendering — optionally pair with a JP-region OFL rounded font when rendering pure Japanese lines so CJK unified glyphs render with authentic Japanese shapes.
   - **Do NOT bundle `OPPOSans-R.ttf`** (proprietary license + 0% Hiragana/Katakana).
   - **Do NOT copy MPL-2.0 source files** from `webgal-mygo` directly unless BandoriTheater intends to stay MPL-2.0 compliant per file; clean-room reimplement the visual grammar from the design tokens above.
   - **Source actual BanG Dream! / MyGO!!!!! models, backgrounds, BGM, and SE externally** (see doc `04`), since `webgal-mygo` contains none.

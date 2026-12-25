/**
 * Clean-room MyGO Theme v3.2.1 design tokens for the BandoriTheater 16:9 stage.
 *
 * Derived from the public visual specification in
 * `docs/research/03-webgal-mygo-analysis.md` §5.1 (no MPL source copied).
 * Every number below is expressed for a logical **1920×1080** stage with the
 * matching **1280×720** (0.5× the 2560×1440 reference) variant so both export
 * resolutions are pixel-exact without runtime division drift.
 *
 * The module is DOM-free at import time so headless unit tests can import it.
 */
import { BAND_PROFILES, type BandProfile } from '../../common/bandori/bands.js';

export const THEME_VERSION = '3.2.1' as const;
export const THEME_NAME = 'MyGO Theme' as const;

/** Logical reference canvas of the MyGO template (2560×1440). */
export const THEME_REF_WIDTH = 2560;
export const THEME_REF_HEIGHT = 1440;
export const STAGE_ASPECT = 16 / 9;

export const STAGE_WIDTH_1080 = 1920;
export const STAGE_HEIGHT_1080 = 1080;
export const STAGE_WIDTH_720 = 1280;
export const STAGE_HEIGHT_720 = 720;

/** 2560×1440 → 1920×1080 and 2560×1440 → 1280×720 scale factors. */
export const SCALE_1080 = 0.75;
export const SCALE_720 = 0.5;

// ---------------------------------------------------------------------------
// Colours (doc 03 §5.1 `colors`)
// ---------------------------------------------------------------------------

export const COLOR_TOKENS = {
  brandPinkPrimary: '#FF3B72',
  brandPinkHighlight: '#FF5081',
  starYellow: '#FFEE55',
  boxSurface: 'rgba(255, 255, 255, 0.80)',
  boxSurfaceTinted: 'rgba(255, 255, 255, 0.86)',
  boxBorder: 'rgba(190, 190, 190, 0.80)',
  boxHardShadow: 'rgba(190, 190, 190, 0.80)',
  halftoneDot: '#BEBEBE',
  dialogueText: '#505050',
  dialogueTextRead: '#C0C0C0',
  nameplateText: '#FFFFFF',
  choiceOuterBg: 'rgba(255, 59, 114, 0.90)',
  choiceInnerBg: 'rgba(255, 255, 255, 0.95)',
  choiceInnerShadow: 'rgba(0, 0, 0, 0.20)',
  choiceOuterShadow: 'rgba(0, 0, 0, 0.30)',
  controlBarBg: 'rgba(255, 255, 255, 0.80)',
  controlTileBg: '#F2F2F2',
  controlText: '#444444',
  titleCardSurface: '#0B0B10',
  telopSurface: 'rgba(255, 59, 114, 0.92)',
  vignetteEdge: 'rgba(0, 0, 0, 0.55)',
} as const;

export type ColorTokenName = keyof typeof COLOR_TOKENS;

// ---------------------------------------------------------------------------
// Dialogue box / nameplate / choice ribbon geometry (doc 03 §5.1)
// ---------------------------------------------------------------------------

export interface DialogueBoxMetrics {
  readonly w: number;
  readonly h: number;
  readonly x: number;
  readonly bottom: number;
  readonly radius: number;
  readonly padY: number;
  readonly padX: number;
  readonly border: number;
  readonly shadowY: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  /** `em`-relative halftone watermark edge length. */
  readonly halftoneSize: number;
  /** `em`-relative shooting-star continue indicator size. */
  readonly continueIconSize: number;
}

export interface NameplateMetrics {
  readonly h: number;
  readonly minW: number;
  readonly maxW: number;
  readonly offsetX: number;
  readonly offsetTop: number;
  readonly border: number;
  readonly padLeft: number;
  readonly padRight: number;
  readonly fontSize: number;
  readonly textStroke: number;
  /** Decorative shooting-star motif (`textbox-meteor.svg`) edge length. */
  readonly meteorSize: number;
}

export interface ChoiceRibbonMetrics {
  readonly outerH: number;
  readonly innerH: number;
  readonly padX: number;
  readonly fontSize: number;
  readonly enterSlideX: number;
  readonly rowGap: number;
  readonly outerRotateDeg: number;
  readonly innerCounterRotateDeg: number;
}

export const DIALOGUE_BOX_1080: DialogueBoxMetrics = {
  w: 1566,
  h: 223,
  x: 177,
  bottom: 57,
  radius: 32,
  padY: 38,
  padX: 43,
  border: 1.5,
  shadowY: 4,
  fontSize: 41,
  lineHeight: 51,
  halftoneSize: 154,
  continueIconSize: 51,
};

export const DIALOGUE_BOX_720: DialogueBoxMetrics = {
  w: 1044,
  h: 149,
  x: 118,
  bottom: 38,
  radius: 22,
  padY: 25,
  padX: 29,
  border: 1.0,
  shadowY: 3,
  fontSize: 28,
  lineHeight: 34,
  halftoneSize: 103,
  continueIconSize: 34,
};

export const NAMEPLATE_1080: NameplateMetrics = {
  h: 71,
  minW: 475,
  maxW: 760,
  offsetX: -5,
  offsetTop: -62,
  border: 3.5,
  padLeft: 32,
  padRight: 81,
  fontSize: 48,
  textStroke: 4,
  meteorSize: 71,
};

export const NAMEPLATE_720: NameplateMetrics = {
  h: 47,
  minW: 317,
  maxW: 507,
  offsetX: -4,
  offsetTop: -41,
  border: 2.25,
  padLeft: 22,
  padRight: 54,
  fontSize: 32,
  textStroke: 2.7,
  meteorSize: 47,
};

export const CHOICE_RIBBON_1080: ChoiceRibbonMetrics = {
  outerH: 102,
  innerH: 75,
  padX: 54,
  fontSize: 38,
  enterSlideX: 225,
  rowGap: 38,
  outerRotateDeg: -1,
  innerCounterRotateDeg: 1,
};

export const CHOICE_RIBBON_720: ChoiceRibbonMetrics = {
  outerH: 68,
  innerH: 50,
  padX: 36,
  fontSize: 26,
  enterSlideX: 150,
  rowGap: 26,
  outerRotateDeg: -1,
  innerCounterRotateDeg: 1,
};

export const NAMEPLATE_SKEW_DEG = 0;
export const NAMEPLATE_GRADIENT_ANGLE_DEG = 135;
export const NAMEPLATE_GRADIENT_SPLIT_PCT = 20;

/** 9-band Live2D staging ratios (doc 03 `live2dSlotsM310`). */
export const LIVE2D_STAGE_TOKENS = {
  scaleMultiplier: 1.25,
  childAnchorYRatio: 0.5556,
  slot3: { left: 0.332, center: 0.5, right: 0.668 },
} as const;

/** Deterministic animation timings in ms (doc 03 §5.1 `timingsMs`). */
export const TIMINGS_MS = {
  figEnter: 300,
  figExit: 450,
  bgEnter: 1000,
  bgExit: 1500,
  choiceEnter: 350,
  choiceEasing: 'ease',
  waitingIconCycle: 1000,
  autoBadgeBlinkCycle: 1000,
  shakeTotal: 1000,
  titleCardDefault: 2500,
  telopDefault: 2400,
  telopIn: 400,
  telopOut: 400,
  emotionIconDefault: 1000,
  typewriterDefaultMsPerChar: 36,
} as const;

export type TimingsMs = typeof TIMINGS_MS;

// ---------------------------------------------------------------------------
// Font stack (SIL OFL only; OPPOSans-R is explicitly excluded)
// ---------------------------------------------------------------------------

/**
 * Font priority: `JiangChengYuanTi_500W` → `ResourceHanRoundedCN` →
 * `SourceHanSerifCN` → generic system fallbacks. All three bundled faces are
 * SIL OFL 1.1; the proprietary `OPPOSans-R.ttf` is never referenced.
 */
export const FONT_STACK =
  '"JiangChengYuanTi 500W", "JiangChengYuanTi", "Resource Han Rounded CN", "ResourceHanRoundedCN", "Source Han Serif CN", "SourceHanSerifCN", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Hiragino Sans", sans-serif';

export const FONT_FAMILIES = {
  rounded: ['JiangChengYuanTi 500W', 'Resource Han Rounded CN', 'ResourceHanRoundedCN'],
  serif: ['Source Han Serif CN', 'SourceHanSerifCN'],
  fallback: ['Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', 'Hiragino Sans', 'sans-serif'],
} as const;

export const FONT_FILES = {
  jiangChengYuanTi: 'JiangChengYuanTi_500W.ttf',
  resourceHanRoundedCn: 'ResourceHanRoundedCN-Regular.ttf',
  sourceHanSerifCn: 'SourceHanSerifCN-Regular.ttf',
} as const;

export const FONT_LICENSES = {
  jiangChengYuanTi: 'SIL OFL 1.1',
  resourceHanRoundedCn: 'SIL OFL 1.1',
  sourceHanSerifCn: 'SIL OFL 1.1',
} as const;

/** Font families that must never appear in the stack (proprietary / 0 kana). */
export const FORBIDDEN_FONT_FAMILIES = ['OPPOSans R', 'OPPOSans-R', 'OPPOSans'] as const;

// ---------------------------------------------------------------------------
// Band accent theming (dynamic 9-band CSS variables)
// ---------------------------------------------------------------------------

export interface BandAccent {
  readonly bandId: number;
  readonly key: string;
  readonly slug: string;
  /** Primary accent (nameplate 80 % stop / choice ribbon fill). */
  readonly primary: string;
  /** Highlight accent (nameplate 20 % stop, lightened from primary). */
  readonly highlight: string;
  /** Text stroke behind the white nameplate glyphs. */
  readonly textStroke: string;
  /** Accent contrast used for focus rings / star fill. */
  readonly star: string;
}

/** MyGO!!!!! is the default theme: exact `#FF3B72` / `#FF5081` diagonal pair. */
export const DEFAULT_ACCENT: BandAccent = {
  bandId: 45,
  key: 'mygo',
  slug: 'mygo',
  primary: '#FF3B72',
  highlight: '#FF5081',
  textStroke: '#FF3B72',
  star: COLOR_TOKENS.starYellow,
};

/** Clamp + round a 0..255 channel. */
function channel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseHex(hex: string): readonly [number, number, number] {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match?.[1]) {
    throw new RangeError(`Expected #rrggbb hex colour, got "${hex}"`);
  }
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff] as const;
}

function toHex(r: number, g: number, b: number): string {
  const hex = (n: number) => channel(n).toString(16).padStart(2, '0').toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Mix two `#rrggbb` colours (`weight` = fraction of `b`, 0..1). */
export function mixHex(a: string, b: string, weight: number): string {
  const t = Math.max(0, Math.min(1, weight));
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  return toHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}

/** Lighten a `#rrggbb` colour toward white. */
export function lightenHex(hex: string, amount: number): string {
  return mixHex(hex, '#FFFFFF', amount);
}

/** Relative luminance (WCAG) for contrast decisions. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Pick `#FFFFFF` or `#303030` text for a background colour. */
export function readableTextColor(backgroundHex: string): string {
  return relativeLuminance(backgroundHex) > 0.55 ? '#303030' : '#FFFFFF';
}

function buildBandAccent(profile: BandProfile): BandAccent {
  const primary = profile.colorCode.toUpperCase();
  const isMygo = profile.key === 'mygo';
  return {
    bandId: profile.bandId,
    key: profile.key,
    slug: profile.slug,
    primary,
    highlight: isMygo ? COLOR_TOKENS.brandPinkHighlight : lightenHex(primary, 0.18),
    textStroke: primary,
    star: COLOR_TOKENS.starYellow,
  };
}

/** All 9 bands keyed by canonical Bestdori `bandId` (1, 2, 3, 4, 5, 18, 21, 45, 46). */
export const BAND_ACCENTS: Readonly<Record<number, BandAccent>> = Object.freeze(
  Object.fromEntries(BAND_PROFILES.map((profile) => [profile.bandId, buildBandAccent(profile)])),
);

export const BAND_ACCENT_LIST: readonly BandAccent[] = BAND_PROFILES.map(
  (profile) => BAND_ACCENTS[profile.bandId] as BandAccent,
);

/** Resolve the accent for a band id, falling back to MyGO!!!!! default pink. */
export function accentForBand(bandId: number | null | undefined): BandAccent {
  if (bandId === null || bandId === undefined) return DEFAULT_ACCENT;
  return BAND_ACCENTS[bandId] ?? DEFAULT_ACCENT;
}

/** Resolve an accent from a raw `#rrggbb` (character colour overrides). */
export function accentFromColor(primary: string): BandAccent {
  const upper = primary.toUpperCase();
  if (upper === DEFAULT_ACCENT.primary) return DEFAULT_ACCENT;
  return {
    ...DEFAULT_ACCENT,
    primary: upper,
    highlight: lightenHex(upper, 0.18),
    textStroke: upper,
  };
}

/** CSS custom properties written by {@link applyBandAccent}. */
export const ACCENT_CSS_VARS = {
  primary: '--bt-accent-primary',
  highlight: '--bt-accent-highlight',
  textStroke: '--bt-accent-text-stroke',
  star: '--bt-accent-star',
  onAccent: '--bt-on-accent',
  choiceOuterBg: '--bt-choice-outer-bg',
} as const;

export type CssVarMap = Record<string, string>;

/** Convert a `#rrggbb` to an `rgba(r, g, b, a)` string. */
export function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = parseHex(hex);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
}

/** CSS variable map for one band accent (pure; used by `applyBandAccent`). */
export function accentCssVars(accent: BandAccent): CssVarMap {
  return {
    [ACCENT_CSS_VARS.primary]: accent.primary,
    [ACCENT_CSS_VARS.highlight]: accent.highlight,
    [ACCENT_CSS_VARS.textStroke]: accent.textStroke,
    [ACCENT_CSS_VARS.star]: accent.star,
    [ACCENT_CSS_VARS.onAccent]: readableTextColor(accent.primary),
    [ACCENT_CSS_VARS.choiceOuterBg]: hexToRgba(accent.primary, 0.9),
  };
}

/** Minimal style surface so tests can pass a plain object without DOM. */
export interface CssVarTarget {
  style: { setProperty(name: string, value: string): void };
}

export function applyCssVars(target: CssVarTarget, vars: CssVarMap): void {
  for (const [name, value] of Object.entries(vars)) {
    target.style.setProperty(name, value);
  }
}

/** Write the 9-band accent variables onto an element (e.g. the overlay root). */
export function applyBandAccent(
  target: CssVarTarget,
  bandId: number | null | undefined,
): BandAccent {
  const accent = accentForBand(bandId);
  applyCssVars(target, accentCssVars(accent));
  return accent;
}

// ---------------------------------------------------------------------------
// Stage scale resolution
// ---------------------------------------------------------------------------

export type StageResolutionKind = '1080p' | '720p' | 'custom';

export interface ThemeLayout {
  readonly kind: StageResolutionKind;
  readonly stageWidth: number;
  readonly stageHeight: number;
  /** Uniform scale applied to the 1920×1080 token set. */
  readonly scale: number;
  readonly dialogueBox: DialogueBoxMetrics;
  readonly nameplate: NameplateMetrics;
  readonly choiceRibbon: ChoiceRibbonMetrics;
}

function scaleMetrics<T extends object>(metrics: T, factor: number): T {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(metrics)) {
    out[key] = typeof value === 'number' ? Math.round(value * factor * 1000) / 1000 : value;
  }
  return out as T;
}

/**
 * Pick the 1920×1080 or 1280×720 token set (exact matches), or uniformly scale
 * the 1080p set for custom 16:9 canvases.
 */
export function resolveThemeLayout(stageWidth: number, stageHeight: number): ThemeLayout {
  if (stageWidth === STAGE_WIDTH_1080 && stageHeight === STAGE_HEIGHT_1080) {
    return {
      kind: '1080p',
      stageWidth,
      stageHeight,
      scale: 1,
      dialogueBox: DIALOGUE_BOX_1080,
      nameplate: NAMEPLATE_1080,
      choiceRibbon: CHOICE_RIBBON_1080,
    };
  }
  if (stageWidth === STAGE_WIDTH_720 && stageHeight === STAGE_HEIGHT_720) {
    return {
      kind: '720p',
      stageWidth,
      stageHeight,
      scale: SCALE_720,
      dialogueBox: DIALOGUE_BOX_720,
      nameplate: NAMEPLATE_720,
      choiceRibbon: CHOICE_RIBBON_720,
    };
  }
  const scale = Math.min(stageWidth / STAGE_WIDTH_1080, stageHeight / STAGE_HEIGHT_1080);
  return {
    kind: 'custom',
    stageWidth,
    stageHeight,
    scale,
    dialogueBox: scaleMetrics(DIALOGUE_BOX_1080, scale),
    nameplate: scaleMetrics(NAMEPLATE_1080, scale),
    choiceRibbon: scaleMetrics(CHOICE_RIBBON_1080, scale),
  };
}

/** CSS variable map describing the stage size + scale for the stylesheet. */
export function stageCssVars(layout: ThemeLayout): CssVarMap {
  return {
    '--bt-stage-w': `${layout.stageWidth}px`,
    '--bt-stage-h': `${layout.stageHeight}px`,
    '--bt-stage-scale': String(layout.scale),
    '--bt-box-w': `${layout.dialogueBox.w}px`,
    '--bt-box-h': `${layout.dialogueBox.h}px`,
    '--bt-box-x': `${layout.dialogueBox.x}px`,
    '--bt-box-bottom': `${layout.dialogueBox.bottom}px`,
    '--bt-box-radius': `${layout.dialogueBox.radius}px`,
    '--bt-box-pad-y': `${layout.dialogueBox.padY}px`,
    '--bt-box-pad-x': `${layout.dialogueBox.padX}px`,
    '--bt-box-border': `${layout.dialogueBox.border}px`,
    '--bt-box-shadow-y': `${layout.dialogueBox.shadowY}px`,
    '--bt-box-font-size': `${layout.dialogueBox.fontSize}px`,
    '--bt-box-line-height': `${layout.dialogueBox.lineHeight}px`,
    '--bt-nameplate-h': `${layout.nameplate.h}px`,
    '--bt-nameplate-min-w': `${layout.nameplate.minW}px`,
    '--bt-nameplate-max-w': `${layout.nameplate.maxW}px`,
    '--bt-nameplate-offset-x': `${layout.nameplate.offsetX}px`,
    '--bt-nameplate-offset-top': `${layout.nameplate.offsetTop}px`,
    '--bt-nameplate-border': `${layout.nameplate.border}px`,
    '--bt-nameplate-pad-left': `${layout.nameplate.padLeft}px`,
    '--bt-nameplate-pad-right': `${layout.nameplate.padRight}px`,
    '--bt-nameplate-font-size': `${layout.nameplate.fontSize}px`,
    '--bt-nameplate-text-stroke': `${layout.nameplate.textStroke}px`,
    '--bt-choice-outer-h': `${layout.choiceRibbon.outerH}px`,
    '--bt-choice-inner-h': `${layout.choiceRibbon.innerH}px`,
    '--bt-choice-pad-x': `${layout.choiceRibbon.padX}px`,
    '--bt-choice-font-size': `${layout.choiceRibbon.fontSize}px`,
    '--bt-choice-enter-slide': `${layout.choiceRibbon.enterSlideX}px`,
    '--bt-choice-row-gap': `${layout.choiceRibbon.rowGap}px`,
  };
}

/** Full boot-time CSS variable set: stage metrics + default MyGO accent. */
export function bootCssVars(
  layout: ThemeLayout,
  bandId: number | null = DEFAULT_ACCENT.bandId,
): CssVarMap {
  return {
    ...stageCssVars(layout),
    ...accentCssVars(accentForBand(bandId)),
  };
}

// ---------------------------------------------------------------------------
// Clean-room SVG motifs (halftone watermark, meteor star, shooting-star cursor)
// ---------------------------------------------------------------------------

export interface SvgMotif {
  readonly viewBox: string;
  readonly markup: string;
}

/** Staggered `#BEBEBE` halftone dot grid (225×169 reference). */
export const HALFTONE_MOTIF: SvgMotif = {
  viewBox: '0 0 225 169',
  markup: (() => {
    const dots: string[] = [];
    for (let row = 0; row < 8; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        const cx = 20 + col * 60 + (row % 2 === 0 ? 0 : 30);
        const cy = 14 + row * 22;
        dots.push(`<circle cx="${cx}" cy="${cy}" r="7.5" fill="#BEBEBE"/>`);
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 225 169">${dots.join('')}</svg>`;
  })(),
};

/** Hollow 5-point star outline + 4 diagonal speed lines (210×200 reference). */
export const METEOR_MOTIF: SvgMotif = {
  viewBox: '0 0 210 200',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 200">' +
    '<g fill="none" stroke="#FFFFFF" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M68 78 L86 112 L124 118 L97 145 L103 182 L68 165 L33 182 L39 145 L12 118 L50 112 Z" stroke-width="10"/>' +
    '<path d="M126 116 L196 40" stroke-width="14"/>' +
    '<path d="M132 142 L190 82" stroke-width="14"/>' +
    '<path d="M144 170 L198 120" stroke-width="14"/>' +
    '<path d="M158 190 L206 152" stroke-width="14"/>' +
    '</g></svg>',
};

/** Crisp vector replacement for the blurry `icon-pink.png` continue cursor. */
export const SHOOTING_STAR_MOTIF: SvgMotif = {
  viewBox: '0 0 64 64',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    '<defs><linearGradient id="bt-star-tail" x1="0" y1="1" x2="1" y2="0">' +
    '<stop offset="0" stop-color="#FF3B72"/><stop offset="1" stop-color="#FFB3C9" stop-opacity="0"/>' +
    '</linearGradient></defs>' +
    '<path d="M42 8 L28 26 L20 22 L23 32 L16 38 L26 38 L24 50 L34 42 L44 46 L39 36 L48 30 L36 29 Z" fill="url(#bt-star-tail)"/>' +
    '<path d="M20 44 L25 49 L20 54 L15 49 Z" fill="#FFEE55"/>' +
    '<path d="M14 40 L17 43 L14 46 L11 43 Z" fill="#FFEE55"/>' +
    '<path d="M46 18 L49 21 L46 24 L43 21 Z" fill="#FFEE55"/>' +
    '</svg>',
};

/** `data:` URI helper for CSS backgrounds (URL-encodes the SVG markup). */
export function svgDataUri(motif: SvgMotif): string {
  return `url("data:image/svg+xml,${encodeURIComponent(motif.markup)}")`;
}

// ---------------------------------------------------------------------------
// Pure animation curves shared by the DOM overlay & tests
// ---------------------------------------------------------------------------

export interface ContinueIndicatorPose {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly translateY: number;
  readonly rotateDeg: number;
  readonly shadowOffsetY: number;
}

type ContinueKeyframe = readonly [number, number, number, number, number, number];

const CONTINUE_KEYFRAMES: readonly ContinueKeyframe[] = [
  // [t, scaleX, scaleY, translateY, rotateDeg, shadowOffsetY]
  [0.0, 3.2, 3.0, 0, 0, 8],
  [0.15, 3.2, 3.2, -2, 0, 6],
  [0.3, 3.2, 3.2, -4, -20, 4],
  [0.5, 3.2, 3.2, -6, 20, 2],
  [0.6, 3.2, 3.2, -5.5, -10, 3],
  [0.7, 3.2, 3.2, -4, 0, 5],
  [1.0, 3.2, 2.4, 0, 0, 8],
];

/** Deterministic 1 s waiting-icon cycle sampled at `nowMs % 1000`. */
export function continueIndicatorPose(nowMs: number): ContinueIndicatorPose {
  const t =
    ((nowMs % TIMINGS_MS.waitingIconCycle) + TIMINGS_MS.waitingIconCycle) %
    TIMINGS_MS.waitingIconCycle;
  const p = t / TIMINGS_MS.waitingIconCycle;
  let a = CONTINUE_KEYFRAMES[0] as (typeof CONTINUE_KEYFRAMES)[number];
  let b = CONTINUE_KEYFRAMES[CONTINUE_KEYFRAMES.length - 1] as (typeof CONTINUE_KEYFRAMES)[number];
  for (let i = 0; i < CONTINUE_KEYFRAMES.length - 1; i += 1) {
    const current = CONTINUE_KEYFRAMES[i] as (typeof CONTINUE_KEYFRAMES)[number];
    const next = CONTINUE_KEYFRAMES[i + 1] as (typeof CONTINUE_KEYFRAMES)[number];
    if (p >= current[0] && p <= next[0]) {
      a = current;
      b = next;
      break;
    }
  }
  const span = b[0] - a[0];
  const local = span > 0 ? (p - a[0]) / span : 0;
  const lerp = (i: 1 | 2 | 3 | 4 | 5): number => a[i] + (b[i] - a[i]) * local;
  return {
    scaleX: lerp(1),
    scaleY: lerp(2),
    translateY: lerp(3),
    rotateDeg: lerp(4),
    shadowOffsetY: lerp(5),
  };
}

/** `cubic-bezier(0.25, 0.1, 0.25, 1)`-free CSS `ease` approximation (deterministic). */
export function easeOutCubic(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return 1 - (1 - x) ** 3;
}

/** Choice ribbon slide-in: 0 → 1 over `enterMs` (deterministic, no CSS keyframes). */
export function choiceEnterProgress(elapsedMs: number, enterMs: number): number {
  if (enterMs <= 0) return 1;
  return easeOutCubic(elapsedMs / enterMs);
}

/** Typewriter character count at `elapsedMs` (sharp per-char pop like MyGO v3.2.1). */
export function typewriterVisibleChars(
  totalChars: number,
  elapsedMs: number,
  msPerChar: number = TIMINGS_MS.typewriterDefaultMsPerChar,
): number {
  if (totalChars <= 0) return 0;
  if (msPerChar <= 0) return totalChars;
  if (elapsedMs <= 0) return 0;
  return Math.min(totalChars, Math.floor(elapsedMs / msPerChar) + 1);
}

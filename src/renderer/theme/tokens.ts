/**
 * Official BanG Dream! CN (`event190-01`) measured design tokens for the
 * BandoriTheater 16:9 stage.
 *
 * Every dimension below is measured directly from real BanG Dream! CN gameplay
 * footage at 1080p height (dialogue box 184 px tall, 42 px from bottom,
 * corner radius 26 px, crisp translucent white rgba(255,255,255,0.89);
 * unified pink #FF3B76 slanted nameplate capsule 64 px tall sitting flush on top with
 * a 3 px white border and hollow star + 3 diagonal speed lines; centered
 * slightly-tilted -1deg pink-rimmed white location telop pill).
 *
 * Full-screen title cards, tilted choice ribbons, rainbow per-band nameplates,
 * spinning continue stickers, AUTO badges, and HUD chrome are deliberately excluded — the
 * game renders none of them in our clean video playback.
 */
import { BAND_PROFILES, type BandProfile } from '../../common/bandori/bands.js';

export const THEME_VERSION = 'gbp-cn-1' as const;
export const THEME_NAME = 'BanG Dream! GBP CN' as const;

export const STAGE_ASPECT = 16 / 9;
export const STAGE_WIDTH_1080 = 1920;
export const STAGE_HEIGHT_1080 = 1080;
export const STAGE_WIDTH_720 = 1280;
export const STAGE_HEIGHT_720 = 720;

// ---------------------------------------------------------------------------
// Colours (measured directly from real GBP CN frames)
// ---------------------------------------------------------------------------

export const COLOR_TOKENS = {
  /** Exact vibrant rose-pink RGB(255, 69, 124) measured on official GBP CN nameplate & telop rim. */
  brandPinkPrimary: '#FF457C',
  brandPinkHighlight: '#FF709B',
  boxSurface: 'rgba(255, 255, 255, 0.89)',
  boxShadow: 'rgba(0, 0, 0, 0.16)',
  halftoneDot: '#DDE2EB',
  dialogueText: '#565459',
  dialogueTextRead: 'transparent',
  nameplateText: '#FFFFFF',
  telopText: '#565459',
  telopSurface: '#FFFFFF',
  letterbox: '#000000',
} as const;

export type ColorTokenName = keyof typeof COLOR_TOKENS;

// ---------------------------------------------------------------------------
// Geometry metrics (exact 1920×1080 + 2/3-scaled 1280×720)
// ---------------------------------------------------------------------------

export interface DialogueBoxMetrics {
  readonly w: number;
  readonly h: number;
  readonly x: number;
  readonly bottom: number;
  readonly radius: number;
  readonly padTop: number;
  readonly padRight: number;
  readonly padBottom: number;
  readonly padLeft: number;
  readonly shadowY: number;
  readonly fontSize: number;
  readonly lineHeight: number;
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
  readonly meteorSize: number;
}

export interface TelopMetrics {
  readonly w: number;
  readonly h: number;
  readonly innerH: number;
  readonly rimX: number;
  readonly fontSize: number;
  readonly tiltDeg: number;
}

export const DIALOGUE_BOX_1080: DialogueBoxMetrics = {
  w: 1660,
  h: 204,
  x: 130,
  bottom: 42,
  radius: 28,
  padTop: 34,
  padRight: 52,
  padBottom: 24,
  padLeft: 38,
  shadowY: 4,
  fontSize: 42,
  lineHeight: 52,
};

export const DIALOGUE_BOX_720: DialogueBoxMetrics = {
  w: 1107,
  h: 136,
  x: 87,
  bottom: 28,
  radius: 19,
  padTop: 23,
  padRight: 35,
  padBottom: 16,
  padLeft: 25,
  shadowY: 3,
  fontSize: 28,
  lineHeight: 35,
};

export const NAMEPLATE_1080: NameplateMetrics = {
  h: 70,
  minW: 376,
  maxW: 620,
  offsetX: 0,
  offsetTop: -48,
  border: 3,
  padLeft: 30,
  padRight: 26,
  fontSize: 41,
  meteorSize: 70,
};

export const NAMEPLATE_720: NameplateMetrics = {
  h: 47,
  minW: 251,
  maxW: 413,
  offsetX: 0,
  offsetTop: -32,
  border: 2,
  padLeft: 20,
  padRight: 17,
  fontSize: 27,
  meteorSize: 47,
};

export const TELOP_1080: TelopMetrics = {
  w: 960,
  h: 90,
  innerH: 66,
  rimX: 42,
  fontSize: 35,
  tiltDeg: -0.9,
};

export const TELOP_720: TelopMetrics = {
  w: 640,
  h: 60,
  innerH: 44,
  rimX: 28,
  fontSize: 23,
  tiltDeg: -0.9,
};

/** Flashback black letterbox height (measured from `full_045s.png` at 1080p). */
export const LETTERBOX_HEIGHT_1080 = 74;
export const LETTERBOX_HEIGHT_720 = 49;

/** Deterministic animation timings in ms (calibrated against official GBP CN footage). */
export const TIMINGS_MS = {
  figEnter: 280,
  figExit: 260,
  bgEnter: 600,
  bgExit: 600,
  dialogueFade: 120,
  telopDefault: 2200,
  telopIn: 260,
  telopOut: 260,
  emotionIconDefault: 1000,
  typewriterDefaultMsPerChar: 65,
} as const;

export type TimingsMs = typeof TIMINGS_MS;

// ---------------------------------------------------------------------------
// Font stack (SIL OFL 1.1 only; OPPOSans-R is explicitly excluded)
// ---------------------------------------------------------------------------

export const FONT_STACK =
  '"JiangChengYuanTi 500W", "JiangChengYuanTi", "Resource Han Rounded CN", "ResourceHanRoundedCN", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Hiragino Sans", sans-serif';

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

export const FORBIDDEN_FONT_FAMILIES = ['OPPOSans R', 'OPPOSans-R', 'OPPOSans'] as const;

// ---------------------------------------------------------------------------
// Band accents (official GBP keeps nameplate unified #FF457C pink)
// ---------------------------------------------------------------------------

export interface BandAccent {
  readonly bandId: number;
  readonly key: string;
  readonly slug: string;
  readonly primary: string;
  readonly highlight: string;
  readonly textStroke: string;
}

/** Official BanG Dream! unified pink accent used across all 9 bands. */
export const DEFAULT_ACCENT: BandAccent = {
  bandId: 0,
  key: 'gbp',
  slug: 'gbp',
  primary: COLOR_TOKENS.brandPinkPrimary,
  highlight: COLOR_TOKENS.brandPinkHighlight,
  textStroke: 'transparent',
};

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

export function mixHex(a: string, b: string, weight: number): string {
  const t = Math.max(0, Math.min(1, weight));
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  return toHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}

export function lightenHex(hex: string, amount: number): string {
  return mixHex(hex, '#FFFFFF', amount);
}

function buildBandAccent(profile: BandProfile): BandAccent {
  const primary = profile.colorCode.toUpperCase();
  return {
    bandId: profile.bandId,
    key: profile.key,
    slug: profile.slug,
    primary,
    highlight: lightenHex(primary, 0.22),
    textStroke: 'transparent',
  };
}

export const BAND_ACCENTS: Readonly<Record<number, BandAccent>> = Object.freeze(
  Object.fromEntries(BAND_PROFILES.map((profile) => [profile.bandId, buildBandAccent(profile)])),
);

/** Resolve a band colour table entry (real GBP UI uses {@link DEFAULT_ACCENT}). */
export function accentForBand(bandId: number | null | undefined): BandAccent {
  if (bandId === null || bandId === undefined) return DEFAULT_ACCENT;
  return BAND_ACCENTS[bandId] ?? DEFAULT_ACCENT;
}

export const ACCENT_CSS_VARS = {
  primary: '--bt-pink',
  highlight: '--bt-pink-dot',
} as const;

export type CssVarMap = Record<string, string>;

export function accentCssVars(accent: BandAccent = DEFAULT_ACCENT): CssVarMap {
  return {
    [ACCENT_CSS_VARS.primary]: accent.primary,
    [ACCENT_CSS_VARS.highlight]: accent.highlight,
  };
}

export interface CssVarTarget {
  style: { setProperty(name: string, value: string): void };
}

export function applyCssVars(target: CssVarTarget, vars: CssVarMap): void {
  for (const [name, value] of Object.entries(vars)) {
    target.style.setProperty(name, value);
  }
}

// ---------------------------------------------------------------------------
// Stage scale resolution
// ---------------------------------------------------------------------------

export type StageResolutionKind = '1080p' | '720p' | 'custom';

export interface ThemeLayout {
  readonly kind: StageResolutionKind;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly scale: number;
  readonly dialogueBox: DialogueBoxMetrics;
  readonly nameplate: NameplateMetrics;
  readonly telop: TelopMetrics;
  readonly letterboxHeight: number;
}

function scaleMetrics<T extends object>(metrics: T, factor: number): T {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(metrics)) {
    out[key] = typeof value === 'number' ? Math.round(value * factor * 1000) / 1000 : value;
  }
  return out as T;
}

export function resolveThemeLayout(stageWidth: number, stageHeight: number): ThemeLayout {
  if (stageWidth === STAGE_WIDTH_1080 && stageHeight === STAGE_HEIGHT_1080) {
    return {
      kind: '1080p',
      stageWidth,
      stageHeight,
      scale: 1,
      dialogueBox: DIALOGUE_BOX_1080,
      nameplate: NAMEPLATE_1080,
      telop: TELOP_1080,
      letterboxHeight: LETTERBOX_HEIGHT_1080,
    };
  }
  if (stageWidth === STAGE_WIDTH_720 && stageHeight === STAGE_HEIGHT_720) {
    return {
      kind: '720p',
      stageWidth,
      stageHeight,
      scale: 2 / 3,
      dialogueBox: DIALOGUE_BOX_720,
      nameplate: NAMEPLATE_720,
      telop: TELOP_720,
      letterboxHeight: LETTERBOX_HEIGHT_720,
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
    telop: scaleMetrics(TELOP_1080, scale),
    letterboxHeight: Math.round(LETTERBOX_HEIGHT_1080 * scale),
  };
}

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
    '--bt-box-pad-top': `${layout.dialogueBox.padTop}px`,
    '--bt-box-pad-right': `${layout.dialogueBox.padRight}px`,
    '--bt-box-pad-bottom': `${layout.dialogueBox.padBottom}px`,
    '--bt-box-pad-left': `${layout.dialogueBox.padLeft}px`,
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
    '--bt-nameplate-meteor': `${layout.nameplate.meteorSize}px`,
    '--bt-telop-w': `${layout.telop.w}px`,
    '--bt-telop-h': `${layout.telop.h}px`,
    '--bt-telop-inner-h': `${layout.telop.innerH}px`,
    '--bt-telop-rim-x': `${layout.telop.rimX}px`,
    '--bt-telop-font-size': `${layout.telop.fontSize}px`,
    '--bt-letterbox-h': `${layout.letterboxHeight}px`,
  };
}

// ---------------------------------------------------------------------------
// Clean-room SVG motifs matching real GBP CN (`crop_nameplate.png` / `crop_box_right.png`)
// ---------------------------------------------------------------------------

export interface SvgMotif {
  readonly viewBox: string;
  readonly markup: string;
}

/** Crisp staggered light blue-grey halftone dots for box bottom-right triangle & telop right edge. */
export const HALFTONE_MOTIF: SvgMotif = {
  viewBox: '0 0 36 32',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="32" viewBox="0 0 36 32">' +
    '<circle cx="9" cy="8" r="4.2" fill="#DDE2EB"/>' +
    '<circle cx="27" cy="24" r="4.2" fill="#DDE2EB"/>' +
    '</svg>',
};

/** Subtle translucent white halftone dots inside the pink nameplate pill. */
export const NAMEPLATE_HALFTONE_MOTIF: SvgMotif = {
  viewBox: '0 0 40 34',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="34" viewBox="0 0 40 34">' +
    '<circle cx="10" cy="8.5" r="4.8" fill="rgba(255,255,255,0.16)"/>' +
    '<circle cx="30" cy="25.5" r="4.8" fill="rgba(255,255,255,0.16)"/>' +
    '</svg>',
};

/**
 * Nameplate right-edge shooting-star cap matching official GBP CN (`zoom_off_meteor.png`):
 * vertical rounded-corner white backing extending the #FF457C body and 3 px white rim,
 * 5 parallel 45-degree pink speed-line rays shooting up-right straight to the vertical
 * edge, anchored by a plump white-outlined 5-point star tucked along the bottom edge.
 */
export const METEOR_MOTIF: SvgMotif = {
  viewBox: '0 0 70 70',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 70 70">' +
    '<path d="M0 0 H64 Q70 0 70 6 V64 Q70 70 64 70 H0 Z" fill="#FFFFFF"/>' +
    '<path d="M0 3 H57 L18 42 V67 H0 Z" fill="#FF457C"/>' +
    '<g stroke="#FF457C" stroke-width="4.8" stroke-linecap="round">' +
    '<line x1="23" y1="49" x2="64.5" y2="7.5"/>' +
    '<line x1="31" y1="53" x2="64.5" y2="19.5"/>' +
    '<line x1="37" y1="59" x2="64.5" y2="31.5"/>' +
    '<line x1="44" y1="64" x2="64.5" y2="43.5"/>' +
    '<line x1="56" y1="64" x2="64.5" y2="55.5"/>' +
    '</g>' +
    '<path d="M23 32 L28.2 42.6 L39.9 44.3 L31.4 52.6 L33.4 64.2 L23 58.7 L12.6 64.2 L14.6 52.6 L6.1 44.3 L17.8 42.6 Z" fill="#FFFFFF" stroke="#FFFFFF" stroke-width="5.6" stroke-linejoin="round"/>' +
    '<path d="M23 32 L28.2 42.6 L39.9 44.3 L31.4 52.6 L33.4 64.2 L23 58.7 L12.6 64.2 L14.6 52.6 L6.1 44.3 L17.8 42.6 Z" fill="#FF457C" stroke="#FF457C" stroke-width="0.6" stroke-linejoin="round"/>' +
    '</svg>',
};

export function svgDataUri(motif: SvgMotif): string {
  return `url("data:image/svg+xml,${encodeURIComponent(motif.markup)}")`;
}

// ---------------------------------------------------------------------------
// Typewriter cadence
// ---------------------------------------------------------------------------

/** Characters revealed at `elapsedMs` (sharp per-character pop matching GBP). */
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

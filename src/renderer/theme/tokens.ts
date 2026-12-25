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
  /** Exact vibrant pink RGB(255, 59, 118) measured on GBP CN nameplate & telop rim. */
  brandPinkPrimary: '#FF3B76',
  brandPinkHighlight: '#FF6B96',
  boxSurface: 'rgba(255, 255, 255, 0.89)',
  boxShadow: 'rgba(0, 0, 0, 0.20)',
  halftoneDot: '#C0C0C8',
  dialogueText: '#4A4A4F',
  dialogueTextRead: 'transparent',
  nameplateText: '#FFFFFF',
  telopText: '#444448',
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
  w: 1580,
  h: 184,
  x: 170,
  bottom: 42,
  radius: 26,
  padTop: 22,
  padRight: 44,
  padBottom: 18,
  padLeft: 38,
  shadowY: 4,
  fontSize: 40,
  lineHeight: 56,
};

export const DIALOGUE_BOX_720: DialogueBoxMetrics = {
  w: 1053,
  h: 123,
  x: 113,
  bottom: 28,
  radius: 17,
  padTop: 15,
  padRight: 29,
  padBottom: 12,
  padLeft: 25,
  shadowY: 3,
  fontSize: 27,
  lineHeight: 37,
};

export const NAMEPLATE_1080: NameplateMetrics = {
  h: 64,
  minW: 340,
  maxW: 620,
  offsetX: 0,
  offsetTop: -61,
  border: 3,
  padLeft: 38,
  padRight: 36,
  fontSize: 42,
  meteorSize: 66,
};

export const NAMEPLATE_720: NameplateMetrics = {
  h: 43,
  minW: 227,
  maxW: 413,
  offsetX: 0,
  offsetTop: -41,
  border: 2,
  padLeft: 25,
  padRight: 24,
  fontSize: 28,
  meteorSize: 44,
};

export const TELOP_1080: TelopMetrics = {
  w: 660,
  h: 64,
  innerH: 46,
  rimX: 29,
  fontSize: 30,
  tiltDeg: -1.4,
};

export const TELOP_720: TelopMetrics = {
  w: 440,
  h: 43,
  innerH: 31,
  rimX: 19,
  fontSize: 20,
  tiltDeg: -1.4,
};

/** Flashback black letterbox height (measured from `full_045s.png` at 1080p). */
export const LETTERBOX_HEIGHT_1080 = 74;
export const LETTERBOX_HEIGHT_720 = 49;

/** Deterministic animation timings in ms (measured from real GBP CN footage). */
export const TIMINGS_MS = {
  figEnter: 380,
  figExit: 360,
  bgEnter: 700,
  bgExit: 700,
  telopDefault: 2400,
  telopIn: 320,
  telopOut: 320,
  emotionIconDefault: 1000,
  typewriterDefaultMsPerChar: 92,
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

/** Delicate staggered light-grey halftone dots for box corner & telop right edge. */
export const HALFTONE_MOTIF: SvgMotif = {
  viewBox: '0 0 56 48',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="48" viewBox="0 0 56 48">' +
    '<circle cx="14" cy="12" r="5.6" fill="#C0C0C8"/>' +
    '<circle cx="42" cy="36" r="5.6" fill="#C0C0C8"/>' +
    '</svg>',
};

/** Subtle translucent white halftone dots inside the pink nameplate pill. */
export const NAMEPLATE_HALFTONE_MOTIF: SvgMotif = {
  viewBox: '0 0 44 36',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" width="44" height="36" viewBox="0 0 44 36">' +
    '<circle cx="11" cy="9" r="5.2" fill="rgba(255,255,255,0.30)"/>' +
    '<circle cx="33" cy="27" r="5.2" fill="rgba(255,255,255,0.30)"/>' +
    '</svg>',
};

/**
 * Nameplate right-edge slanted cap matching `crop_nameplate.png`:
 * continues the pink body & 3 px top/bottom white rim into a 48° diagonal
 * right cut lined by 3 parallel white streaks + a hollow white-outlined
 * 5-point star resting cleanly at the bottom edge.
 */
export const METEOR_MOTIF: SvgMotif = {
  viewBox: '0 0 78 68',
  markup:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 78 68">' +
    '<path d="M0 2.5 H68 C71.5 2.5 73 5.5 70 9 L22 62.5 H0 Z" fill="#FF3B76"/>' +
    '<path d="M0 1.5 H68 C72 1.5 73.5 4.8 70.5 8.5 L22 62.5 H0" fill="none" stroke="#FFFFFF" stroke-width="3.2" stroke-linejoin="round"/>' +
    '<g stroke="#FFFFFF" stroke-width="3.2" stroke-linecap="round">' +
    '<line x1="61" y1="3" x2="14" y2="57"/>' +
    '<line x1="50" y1="3" x2="5" y2="54"/>' +
    '</g>' +
    '<path d="M18 33 L22.7 43.2 L33.8 44.6 L25.6 52.1 L27.8 63 L18 57.3 L8.2 63 L10.4 52.1 L2.2 44.6 L13.3 43.2 Z" fill="#FF3B76" stroke="#FFFFFF" stroke-width="3.2" stroke-linejoin="round"/>' +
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

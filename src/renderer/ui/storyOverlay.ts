/**
 * DOM/SVG story overlay — clean-room Bandori dialogue box, nameplate, choices,
 * episode title card, location telop, emotion icons and the clean-video HUD
 * toggle.
 *
 * Every animation value is a pure function of the 60 Hz virtual clock
 * (`nowMs`), so headless frame-stepped capture stays deterministic (no CSS
 * `@keyframes` dependence). Geometry comes from `theme/tokens.ts` CSS vars.
 */
import type {
  EmotionIcon,
  LipSyncMode,
  TelopPosition,
  TitleCardStyle,
} from '../../common/storySchema.js';
import { EMOTION_ICON_SPECS, emotionIconFrame } from '../effects/effectController.js';
import {
  HALFTONE_MOTIF,
  METEOR_MOTIF,
  SHOOTING_STAR_MOTIF,
  TIMINGS_MS,
  accentCssVars,
  accentFromColor,
  accentForBand,
  applyCssVars,
  choiceEnterProgress,
  continueIndicatorPose,
  resolveThemeLayout,
  stageCssVars,
  svgDataUri,
  type BandAccent,
} from '../theme/tokens.js';

export interface StoryOverlayOptions {
  readonly root: HTMLElement;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly cleanVideo?: boolean;
  readonly bandId?: number | null;
}

export interface DialoguePresentation {
  readonly visible: boolean;
  readonly speakerName: string;
  readonly body: string;
  /** Number of typewriter characters revealed (defaults to the full body). */
  readonly visibleChars?: number;
  readonly lipSyncMode?: LipSyncMode;
  readonly waiting?: boolean;
  readonly bandId?: number | null;
  /** Per-character `#rrggbb` accent override (takes precedence over bandId). */
  readonly accentColor?: string;
  readonly nowMs?: number;
}

export interface ChoicePresentation {
  readonly labels: readonly string[];
  readonly selectedIndex: number;
  readonly enterMs: number;
  readonly elapsedMs: number;
  readonly visible: boolean;
}

export interface TitleCardPresentation {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly style: TitleCardStyle;
  readonly themeColor?: string;
  readonly elapsedMs: number;
  readonly durationSec: number;
}

export interface TelopPresentation {
  readonly visible: boolean;
  readonly text: string;
  readonly subtext?: string;
  readonly position: TelopPosition;
  readonly elapsedMs: number;
  readonly durationSec: number;
}

// ---------------------------------------------------------------------------
// Pure animation helpers (deterministic; unit-testable without DOM)
// ---------------------------------------------------------------------------

/** Shooting-star continue indicator inline transform at `nowMs` (1 s cycle). */
export function continueIndicatorTransform(nowMs: number): string {
  const pose = continueIndicatorPose(nowMs);
  return `scale(${pose.scaleX.toFixed(3)}, ${pose.scaleY.toFixed(3)}) translateY(${pose.translateY.toFixed(2)}px) rotate(${pose.rotateDeg.toFixed(2)}deg)`;
}

/** Telop banner opacity (400 ms in, 400 ms out) at `elapsedMs`. */
export function telopAlphaAt(elapsedMs: number, durationMs: number): number {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (elapsedMs < 0 || elapsedMs >= durationMs) return 0;
  const fadeIn = Math.min(1, elapsedMs / TIMINGS_MS.telopIn);
  const fadeOut = Math.min(1, (durationMs - elapsedMs) / TIMINGS_MS.telopOut);
  return Math.max(0, Math.min(fadeIn, fadeOut));
}

/** Title card opacity (300 ms in, 400 ms out) at `elapsedMs`. */
export function titleCardAlphaAt(elapsedMs: number, durationMs: number): number {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (elapsedMs < 0 || elapsedMs >= durationMs) return 0;
  const fadeIn = Math.min(1, elapsedMs / 300);
  const fadeOut = Math.min(1, (durationMs - elapsedMs) / 400);
  return Math.max(0, Math.min(fadeIn, fadeOut));
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function createElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className.length > 0) node.className = className;
  return node;
}

function createSvgLayer(doc: Document, className: string, svgMarkup: string): HTMLElement {
  const holder = doc.createElement('div');
  holder.className = className;
  holder.innerHTML = svgMarkup;
  const svg = holder.firstElementChild;
  if (svg !== null) {
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
  }
  return holder;
}

export class StoryOverlay {
  private readonly doc: Document;
  private readonly root: HTMLElement;
  private readonly dialogueEl: HTMLDivElement;
  private readonly nameplateEl: HTMLDivElement;
  private readonly nameplateTextEl: HTMLSpanElement;
  private readonly bodyEl: HTMLParagraphElement;
  private readonly continueEl: HTMLDivElement;
  private readonly choicesEl: HTMLDivElement;
  private readonly titleCardEl: HTMLDivElement;
  private readonly titleCardTitleEl: HTMLHeadingElement;
  private readonly titleCardSubtitleEl: HTMLParagraphElement;
  private readonly titleCardAccentEl: HTMLDivElement;
  private readonly telopEl: HTMLDivElement;
  private readonly telopTextEl: HTMLDivElement;
  private readonly telopSubtextEl: HTMLDivElement;
  private readonly emotionEl: HTMLDivElement;
  private readonly hudEl: HTMLDivElement;
  private readonly cleanToggleEl: HTMLButtonElement;
  private cleanVideo: boolean;
  private accent: BandAccent;
  private currentBody = '';
  private currentVisibleChars = 0;
  private waiting = false;
  private waitingNowMs = 0;

  constructor(options: StoryOverlayOptions) {
    if (typeof document === 'undefined') {
      throw new Error('StoryOverlay requires a DOM document');
    }
    this.doc = document;
    this.root = options.root;
    this.cleanVideo = options.cleanVideo === true;
    this.accent = accentForBand(options.bandId);

    const layout = resolveThemeLayout(options.stageWidth, options.stageHeight);
    this.root.classList.add('bt-overlay');
    this.root.dataset.cleanVideo = String(this.cleanVideo);
    applyCssVars(this.root, stageCssVars(layout));
    applyCssVars(this.root, accentCssVars(this.accent));
    this.root.style.setProperty('--bt-motif-halftone', svgDataUri(HALFTONE_MOTIF));
    this.root.style.setProperty('--bt-motif-meteor', svgDataUri(METEOR_MOTIF));
    this.root.style.setProperty('--bt-motif-star', svgDataUri(SHOOTING_STAR_MOTIF));

    // --- Dialogue box + halftone watermark + nameplate + continue star ---
    this.dialogueEl = createElement(this.doc, 'div', 'bt-dialogue');
    this.dialogueEl.dataset.visible = 'false';
    const halftone = createSvgLayer(this.doc, 'bt-dialogue__halftone', HALFTONE_MOTIF.markup);
    this.bodyEl = createElement(this.doc, 'p', 'bt-dialogue__body');
    this.bodyEl.dataset.lipsyncMode = '1';
    this.continueEl = createElement(this.doc, 'div', 'bt-continue');
    this.continueEl.dataset.visible = 'false';

    this.nameplateEl = createElement(this.doc, 'div', 'bt-nameplate');
    this.nameplateTextEl = createElement(this.doc, 'span', 'bt-nameplate__text');
    const meteor = createSvgLayer(this.doc, 'bt-nameplate__meteor', METEOR_MOTIF.markup);
    this.nameplateEl.append(this.nameplateTextEl, meteor);
    this.dialogueEl.append(halftone, this.nameplateEl, this.bodyEl, this.continueEl);

    // --- Choices ---
    this.choicesEl = createElement(this.doc, 'div', 'bt-choices');
    this.choicesEl.dataset.visible = 'false';

    // --- Title card ---
    this.titleCardEl = createElement(this.doc, 'div', 'bt-title-card bt-title-card--band');
    this.titleCardEl.dataset.visible = 'false';
    this.titleCardAccentEl = createElement(this.doc, 'div', 'bt-title-card__accent');
    this.titleCardTitleEl = createElement(this.doc, 'h1', 'bt-title-card__title');
    this.titleCardSubtitleEl = createElement(this.doc, 'p', 'bt-title-card__subtitle');
    this.titleCardEl.append(
      this.titleCardAccentEl,
      this.titleCardTitleEl,
      this.titleCardSubtitleEl,
    );

    // --- Telop ---
    this.telopEl = createElement(this.doc, 'div', 'bt-telop');
    this.telopEl.dataset.position = 'top-left';
    this.telopEl.dataset.visible = 'false';
    this.telopTextEl = createElement(this.doc, 'div', 'bt-telop__text');
    this.telopSubtextEl = createElement(this.doc, 'div', 'bt-telop__subtext');
    this.telopEl.append(this.telopTextEl, this.telopSubtextEl);

    // --- Emotion icon ---
    this.emotionEl = createElement(this.doc, 'div', 'bt-emotion-icon');
    this.emotionEl.style.display = 'none';

    // --- HUD (hidden in clean-video mode) ---
    this.hudEl = createElement(this.doc, 'div', 'bt-hud');
    this.cleanToggleEl = createElement(this.doc, 'button', 'bt-hud__button');
    this.cleanToggleEl.type = 'button';
    this.cleanToggleEl.textContent = 'CLEAN VIDEO';
    this.cleanToggleEl.dataset.active = String(this.cleanVideo);
    this.cleanToggleEl.addEventListener('click', () => {
      this.setCleanVideo(!this.cleanVideo);
    });
    this.hudEl.append(this.cleanToggleEl);

    this.root.append(
      this.dialogueEl,
      this.choicesEl,
      this.telopEl,
      this.emotionEl,
      this.titleCardEl,
      this.hudEl,
    );
  }

  get cleanVideoEnabled(): boolean {
    return this.cleanVideo;
  }

  get accentColor(): BandAccent {
    return this.accent;
  }

  /** Re-apply the stage geometry CSS vars after the output resolution changes. */
  setStageSize(stageWidth: number, stageHeight: number): void {
    applyCssVars(this.root, stageCssVars(resolveThemeLayout(stageWidth, stageHeight)));
  }

  /** Toggle clean-video mode: hides HUD buttons/chrome while keeping story UI. */
  setCleanVideo(enabled: boolean): void {
    this.cleanVideo = enabled;
    this.root.dataset.cleanVideo = String(enabled);
    this.cleanToggleEl.dataset.active = String(enabled);
  }

  toggleCleanVideo(): boolean {
    this.setCleanVideo(!this.cleanVideo);
    return this.cleanVideo;
  }

  /** Apply a band accent (9-band dynamic CSS variable theming). */
  setBandAccent(bandId: number | null | undefined): BandAccent {
    this.accent = accentForBand(bandId);
    applyCssVars(this.root, accentCssVars(this.accent));
    return this.accent;
  }

  /** Apply an explicit `#rrggbb` character accent. */
  setAccentColor(hex: string): BandAccent {
    this.accent = accentFromColor(hex);
    applyCssVars(this.root, accentCssVars(this.accent));
    return this.accent;
  }

  renderDialogue(presentation: DialoguePresentation): void {
    if (!presentation.visible) {
      this.hideDialogue();
      return;
    }
    if (presentation.accentColor !== undefined) {
      this.setAccentColor(presentation.accentColor);
    } else if (presentation.bandId !== undefined) {
      this.setBandAccent(presentation.bandId);
    }

    this.dialogueEl.dataset.visible = 'true';
    this.nameplateEl.style.display = presentation.speakerName.length > 0 ? 'inline-flex' : 'none';
    this.nameplateTextEl.textContent = presentation.speakerName;

    this.currentBody = presentation.body;
    const total = presentation.body.length;
    const visibleChars = Math.max(
      0,
      Math.min(total, Math.floor(presentation.visibleChars ?? total)),
    );
    this.currentVisibleChars = visibleChars;
    this.renderBody(visibleChars);

    this.bodyEl.dataset.lipsyncMode = String(presentation.lipSyncMode ?? 1);

    this.waiting = presentation.waiting === true;
    this.waitingNowMs = presentation.nowMs ?? 0;
    this.updateContinueIndicator();
  }

  private renderBody(visibleChars: number): void {
    this.bodyEl.textContent = '';
    const revealed = this.currentBody.slice(0, visibleChars);
    const rest = this.currentBody.slice(visibleChars);
    this.bodyEl.append(this.doc.createTextNode(revealed));
    if (rest.length > 0) {
      const pending = this.doc.createElement('span');
      pending.className = 'bt-char--read';
      pending.textContent = rest;
      this.bodyEl.append(pending);
    }
  }

  /** Advance the typewriter deterministically (call every 60 Hz frame). */
  setTypewriterChars(visibleChars: number): void {
    const clamped = Math.max(0, Math.min(this.currentBody.length, Math.floor(visibleChars)));
    if (clamped === this.currentVisibleChars) return;
    this.currentVisibleChars = clamped;
    this.renderBody(clamped);
  }

  /** Update the shooting-star continue indicator phase from `nowMs`. */
  setWaiting(waiting: boolean, nowMs: number): void {
    this.waiting = waiting;
    this.waitingNowMs = nowMs;
    this.updateContinueIndicator();
  }

  private updateContinueIndicator(): void {
    this.continueEl.dataset.visible = String(this.waiting);
    if (!this.waiting) return;
    this.continueEl.style.transform = continueIndicatorTransform(this.waitingNowMs);
    const pose = continueIndicatorPose(this.waitingNowMs);
    this.continueEl.style.filter = `drop-shadow(0 ${pose.shadowOffsetY.toFixed(2)}px 1px rgba(120, 120, 120, 0.7))`;
  }

  hideDialogue(): void {
    this.dialogueEl.dataset.visible = 'false';
    this.waiting = false;
    this.continueEl.dataset.visible = 'false';
  }

  renderChoices(presentation: ChoicePresentation): void {
    if (!presentation.visible || presentation.labels.length === 0) {
      this.choicesEl.dataset.visible = 'false';
      return;
    }
    this.choicesEl.dataset.visible = 'true';
    this.choicesEl.textContent = '';
    const slide = 225;
    presentation.labels.forEach((label, index) => {
      const button = createElement(this.doc, 'button', 'bt-choice');
      button.type = 'button';
      button.dataset.index = String(index);
      button.dataset.selected = String(index === presentation.selectedIndex);
      const inner = createElement(this.doc, 'span', 'bt-choice__inner');
      const halftone = createSvgLayer(this.doc, 'bt-choice__halftone', HALFTONE_MOTIF.markup);
      const text = createElement(this.doc, 'span', 'bt-choice__label');
      text.textContent = label;
      inner.append(halftone, text);
      button.append(inner);
      const progress = choiceEnterProgress(
        presentation.elapsedMs - index * 40,
        presentation.enterMs,
      );
      button.style.opacity = String(Math.max(0, Math.min(1, progress)));
      button.style.transform = `translateX(${((1 - progress) * slide).toFixed(2)}px) rotate(-1deg)`;
      this.choicesEl.append(button);
    });
  }

  hideChoices(): void {
    this.choicesEl.dataset.visible = 'false';
    this.choicesEl.textContent = '';
  }

  renderTitleCard(presentation: TitleCardPresentation): void {
    if (!presentation.visible) {
      this.hideTitleCard();
      return;
    }
    const durationMs = presentation.durationSec * 1000;
    const alpha = titleCardAlphaAt(presentation.elapsedMs, durationMs);
    this.titleCardEl.dataset.visible = alpha > 0.001 ? 'true' : 'false';
    this.titleCardEl.style.opacity = String(alpha);
    this.titleCardEl.className = `bt-title-card bt-title-card--${presentation.style}`;
    this.titleCardTitleEl.textContent = presentation.title;
    this.titleCardSubtitleEl.textContent = presentation.subtitle ?? '';
    this.titleCardSubtitleEl.style.display = presentation.subtitle ? 'block' : 'none';
    if (presentation.themeColor !== undefined) {
      this.titleCardAccentEl.style.background = presentation.themeColor;
      this.titleCardEl.style.setProperty('--bt-accent-primary', presentation.themeColor);
    } else {
      this.titleCardAccentEl.style.background = '';
      this.titleCardEl.style.removeProperty('--bt-accent-primary');
    }
  }

  hideTitleCard(): void {
    this.titleCardEl.dataset.visible = 'false';
    this.titleCardEl.style.opacity = '0';
  }

  renderTelop(presentation: TelopPresentation): void {
    if (!presentation.visible) {
      this.hideTelop();
      return;
    }
    const durationMs = presentation.durationSec * 1000;
    const alpha = telopAlphaAt(presentation.elapsedMs, durationMs);
    const visible = alpha > 0.001;
    this.telopEl.dataset.visible = String(visible);
    this.telopEl.dataset.position = presentation.position;
    this.telopEl.style.opacity = String(alpha);
    this.telopTextEl.textContent = presentation.text;
    this.telopSubtextEl.textContent = presentation.subtext ?? '';
    this.telopSubtextEl.style.display = presentation.subtext ? 'block' : 'none';
  }

  hideTelop(): void {
    this.telopEl.dataset.visible = 'false';
    this.telopEl.style.opacity = '0';
  }

  /** Render a deterministic emotion icon above an actor (x/y in logical px). */
  renderEmotionIcon(
    icon: EmotionIcon,
    x: number,
    y: number,
    elapsedMs: number,
    durationMs: number,
  ): void {
    const frame = emotionIconFrame(icon, elapsedMs, durationMs);
    if (!frame.visible) {
      this.emotionEl.style.display = 'none';
      return;
    }
    const spec = EMOTION_ICON_SPECS[icon];
    this.emotionEl.style.display = 'inline-flex';
    this.emotionEl.textContent = spec.glyph;
    this.emotionEl.style.left = `${x + frame.offsetX}px`;
    this.emotionEl.style.top = `${y + frame.offsetY}px`;
    this.emotionEl.style.opacity = String(frame.opacity);
    this.emotionEl.style.transform = `scale(${frame.scale.toFixed(3)}) rotate(${frame.rotationDeg.toFixed(2)}deg)`;
  }

  clearEmotionIcon(): void {
    this.emotionEl.style.display = 'none';
  }

  /** Remove all overlay nodes (used by `dispose()`). */
  destroy(): void {
    this.root.textContent = '';
    this.root.classList.remove('bt-overlay');
  }
}

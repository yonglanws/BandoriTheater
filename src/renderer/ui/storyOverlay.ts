/**
 * Authentic BanG Dream! CN DOM/SVG story overlay.
 *
 * Matches real GBP CN gameplay footage:
 *  - Crisp translucent white dialogue box with delicate bottom-right halftone dots
 *  - Unified GBP pink (#FF3B76) nameplate capsule sitting flush on top
 *  - Centered pink-rimmed white location telop pill (`effectType === 8`)
 *  - Optional subtle flashback letterbox bars (`effectType === 5`)
 *  - Optional emotion icon
 *
 * Full-screen title cards, tilted choice ribbons, spinning continue stickers,
 * and fake HUD chrome are deliberately NOT rendered.
 */
import type { EmotionIcon, LipSyncMode, TelopPosition } from '../../common/storySchema.js';
import { EMOTION_ICON_SPECS, emotionIconFrame } from '../effects/effectController.js';
import {
  DEFAULT_ACCENT,
  HALFTONE_MOTIF,
  METEOR_MOTIF,
  NAMEPLATE_HALFTONE_MOTIF,
  TIMINGS_MS,
  accentCssVars,
  applyCssVars,
  resolveThemeLayout,
  stageCssVars,
  svgDataUri,
} from '../theme/tokens.js';

export interface StoryOverlayOptions {
  readonly root: HTMLElement;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly cleanVideo?: boolean;
}

export interface DialoguePresentation {
  readonly visible: boolean;
  readonly speakerName: string;
  readonly body: string;
  readonly visibleChars?: number;
  readonly lipSyncMode?: LipSyncMode;
}

export interface TelopPresentation {
  readonly visible: boolean;
  readonly text: string;
  readonly subtext?: string;
  readonly position?: TelopPosition;
  readonly elapsedMs: number;
  readonly durationSec: number;
}

/** Telop banner opacity (320 ms fade in, 320 ms fade out). */
export function telopAlphaAt(elapsedMs: number, durationMs: number): number {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (elapsedMs < 0 || elapsedMs >= durationMs) return 0;
  const fadeIn = Math.min(1, elapsedMs / TIMINGS_MS.telopIn);
  const fadeOut = Math.min(1, (durationMs - elapsedMs) / TIMINGS_MS.telopOut);
  return Math.max(0, Math.min(fadeIn, fadeOut));
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className.length > 0) node.className = className;
  return node;
}

export class StoryOverlay {
  private readonly doc: Document;
  private readonly root: HTMLElement;
  private stageWidth: number;
  private stageHeight: number;
  private readonly letterboxTopEl: HTMLDivElement;
  private readonly letterboxBottomEl: HTMLDivElement;
  private readonly dialogueEl: HTMLDivElement;
  private readonly nameplateEl: HTMLDivElement;
  private readonly nameplateTextEl: HTMLSpanElement;
  private readonly bodyEl: HTMLParagraphElement;
  private readonly telopEl: HTMLDivElement;
  private readonly telopTextEl: HTMLSpanElement;
  private readonly emotionEl: HTMLDivElement;
  private currentBody = '';
  private currentVisibleChars = 0;

  constructor(options: StoryOverlayOptions) {
    if (typeof document === 'undefined') {
      throw new Error('StoryOverlay requires a DOM document');
    }
    this.doc = document;
    this.root = options.root;
    this.stageWidth = options.stageWidth;
    this.stageHeight = options.stageHeight;

    const layout = resolveThemeLayout(options.stageWidth, options.stageHeight);
    this.root.classList.add('bt-overlay');
    applyCssVars(this.root, stageCssVars(layout));
    applyCssVars(this.root, accentCssVars(DEFAULT_ACCENT));
    this.root.style.setProperty('--bt-motif-halftone', svgDataUri(HALFTONE_MOTIF));
    this.root.style.setProperty('--bt-motif-nameplate-dots', svgDataUri(NAMEPLATE_HALFTONE_MOTIF));
    this.root.style.setProperty('--bt-motif-meteor', svgDataUri(METEOR_MOTIF));

    // Flashback letterbox bars (hidden unless effectType 5 flashback active)
    this.letterboxTopEl = createElement(this.doc, 'div', 'bt-letterbox bt-letterbox--top');
    this.letterboxTopEl.dataset.visible = 'false';
    this.letterboxBottomEl = createElement(this.doc, 'div', 'bt-letterbox bt-letterbox--bottom');
    this.letterboxBottomEl.dataset.visible = 'false';

    // Dialogue box + clipped corner halftone layer + unified pink nameplate
    this.dialogueEl = createElement(this.doc, 'div', 'bt-dialogue');
    this.dialogueEl.dataset.visible = 'false';
    const boxDots = createElement(this.doc, 'div', 'bt-dialogue__dots');
    this.bodyEl = createElement(this.doc, 'p', 'bt-dialogue__body');
    this.bodyEl.dataset.lipsyncMode = '1';

    this.nameplateEl = createElement(this.doc, 'div', 'bt-nameplate');
    const nameplateDots = createElement(this.doc, 'div', 'bt-nameplate__dots');
    this.nameplateTextEl = createElement(this.doc, 'span', 'bt-nameplate__text');
    const meteor = createElement(this.doc, 'div', 'bt-nameplate__meteor');
    this.nameplateEl.append(nameplateDots, this.nameplateTextEl, meteor);
    this.dialogueEl.append(boxDots, this.nameplateEl, this.bodyEl);

    // Centered location telop pill (`江户川乐器店`)
    this.telopEl = createElement(this.doc, 'div', 'bt-telop');
    this.telopEl.dataset.visible = 'false';
    const telopInner = createElement(this.doc, 'div', 'bt-telop__inner');
    this.telopTextEl = createElement(this.doc, 'span', 'bt-telop__text');
    telopInner.append(this.telopTextEl);
    this.telopEl.append(telopInner);

    // Emotion icon
    this.emotionEl = createElement(this.doc, 'div', 'bt-emotion-icon');
    this.emotionEl.style.display = 'none';

    this.root.append(
      this.letterboxTopEl,
      this.letterboxBottomEl,
      this.dialogueEl,
      this.telopEl,
      this.emotionEl,
    );
  }

  get cleanVideoEnabled(): boolean {
    return true;
  }

  setStageSize(stageWidth: number, stageHeight: number): void {
    this.stageWidth = stageWidth;
    this.stageHeight = stageHeight;
    applyCssVars(this.root, stageCssVars(resolveThemeLayout(stageWidth, stageHeight)));
  }

  setCleanVideo(_enabled: boolean): void {
    // Always clean game-style presentation; no HUD buttons exist.
  }

  toggleCleanVideo(): boolean {
    return true;
  }

  setFlashbackLetterbox(active: boolean): void {
    const val = String(active);
    this.letterboxTopEl.dataset.visible = val;
    this.letterboxBottomEl.dataset.visible = val;
  }

  renderDialogue(presentation: DialoguePresentation): void {
    if (!presentation.visible) {
      this.hideDialogue();
      return;
    }
    this.dialogueEl.dataset.visible = 'true';
    const hasName = presentation.speakerName.trim().length > 0;
    this.nameplateEl.style.display = hasName ? 'inline-flex' : 'none';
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
  }

  private renderBody(visibleChars: number): void {
    this.bodyEl.textContent = '';
    const revealed = this.currentBody.slice(0, visibleChars);
    const rest = this.currentBody.slice(visibleChars);
    this.bodyEl.append(this.doc.createTextNode(revealed));
    if (rest.length > 0) {
      const pending = this.doc.createElement('span');
      pending.className = 'bt-char--pending';
      pending.textContent = rest;
      this.bodyEl.append(pending);
    }
  }

  setTypewriterChars(visibleChars: number): void {
    const clamped = Math.max(0, Math.min(this.currentBody.length, Math.floor(visibleChars)));
    if (clamped === this.currentVisibleChars) return;
    this.currentVisibleChars = clamped;
    this.renderBody(clamped);
  }

  setDialogueOpacity(alpha: number): void {
    const clamped = Math.max(0, Math.min(1, alpha));
    this.dialogueEl.style.opacity = clamped.toFixed(3);
    if (clamped <= 0.004) {
      this.dialogueEl.dataset.visible = 'false';
      this.dialogueEl.style.visibility = 'hidden';
    } else {
      this.dialogueEl.dataset.visible = 'true';
      this.dialogueEl.style.visibility = 'visible';
    }
  }

  hideDialogue(): void {
    this.dialogueEl.dataset.visible = 'false';
    this.dialogueEl.style.opacity = '0';
    this.dialogueEl.style.visibility = 'hidden';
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
    this.telopEl.style.opacity = String(alpha);
    this.telopEl.style.transform = 'translate(-50%, -50%) rotate(-0.9deg)';
    this.telopTextEl.textContent = presentation.text;
  }

  hideTelop(): void {
    this.telopEl.dataset.visible = 'false';
    this.telopEl.style.opacity = '0';
  }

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
    const sx = this.stageWidth / 1280;
    const sy = this.stageHeight / 720;
    this.emotionEl.style.display = 'inline-flex';
    this.emotionEl.textContent = spec.glyph;
    this.emotionEl.style.left = `${(x + frame.offsetX) * sx}px`;
    this.emotionEl.style.top = `${(y + frame.offsetY) * sy}px`;
    this.emotionEl.style.opacity = String(frame.opacity);
    this.emotionEl.style.transform = `translate(-50%, -50%) scale(${(frame.scale * sy).toFixed(3)}) rotate(${frame.rotationDeg.toFixed(2)}deg)`;
  }

  clearEmotionIcon(): void {
    this.emotionEl.style.display = 'none';
  }

  /** Read-only DOM state signature for compositor tab-capture static frame dedup (`P1-19`). */
  getRenderSignature(): string {
    return [
      this.letterboxTopEl.dataset.visible ?? '',
      this.letterboxBottomEl.dataset.visible ?? '',
      this.dialogueEl.dataset.visible ?? '',
      this.dialogueEl.style.visibility ?? '',
      this.dialogueEl.style.opacity ?? '',
      this.nameplateEl.style.display ?? '',
      this.nameplateTextEl.textContent ?? '',
      this.bodyEl.textContent ?? '',
      this.bodyEl.dataset.lipsyncMode ?? '',
      this.telopEl.dataset.visible ?? '',
      this.telopEl.style.opacity ?? '',
      this.telopEl.style.transform ?? '',
      this.telopTextEl.textContent ?? '',
      this.emotionEl.style.display ?? '',
      this.emotionEl.textContent ?? '',
      this.emotionEl.style.left ?? '',
      this.emotionEl.style.top ?? '',
      this.emotionEl.style.opacity ?? '',
      this.emotionEl.style.transform ?? '',
    ].join('|');
  }

  destroy(): void {
    this.root.textContent = '';
    this.root.classList.remove('bt-overlay');
  }
}

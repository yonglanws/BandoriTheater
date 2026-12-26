/**
 * Real GBP Live2D `.exp.json` & `.mtn` curve semantics inspector.
 *
 * Mirrors SekaiTheater's `facialSemantics.ts` / NotesTheater's
 * `actingSemantics.js`: instead of blindly trusting clip filenames (`nf01`,
 * `smile01`), reads the actual cached Live2D expression parameters and motion
 * headers/durations so the AI director sees accurate eye-open, brow, mouth,
 * cheek, tear, and duration notes per costume.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export interface ExpressionSemantic {
  readonly name: string;
  readonly summary: string;
  readonly closedEyes: boolean;
  readonly blush: boolean;
  readonly tear: boolean;
  readonly frown: boolean;
  readonly smile: boolean;
  readonly surprised: boolean;
}

export interface MotionSemanticMeta {
  readonly name: string;
  readonly durationSec: number;
  readonly fadeInMs: number;
}

export interface CostumeLive2dSemantics {
  readonly bundleKey: string;
  readonly expressions: Readonly<Record<string, ExpressionSemantic>>;
  readonly motions: Readonly<Record<string, MotionSemanticMeta>>;
}

interface CachedSemantics {
  readonly mtimeMs: number;
  readonly result: CostumeLive2dSemantics;
}

const semanticsCache = new Map<string, CachedSemantics>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveContainedFile(baseDir: string, relFile: string): string | null {
  if (relFile === '' || relFile.includes('\0') || path.isAbsolute(relFile)) return null;
  const abs = path.resolve(baseDir, relFile);
  const rel = path.relative(baseDir, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

function isReadableFile(absPath: string): boolean {
  try {
    return existsSync(absPath) && statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function classifyExpressionParams(name: string, params: readonly unknown[]): ExpressionSemantic {
  let eyeOpen = 1;
  let eyeSmile = 0;
  let browY = 0;
  let browAngle = 0;
  let mouthForm = 0;
  let cheek = 0;
  let tear = 0;
  let shade = 0;
  let eyeCount = 0;
  let eyeOpenSum = 0;

  for (const rawParam of params) {
    if (!isPlainRecord(rawParam) || typeof rawParam.id !== 'string') continue;
    const id = rawParam.id.toUpperCase().replace(/[\s_-]+/g, '');
    const val =
      typeof rawParam.val === 'number' && Number.isFinite(rawParam.val) ? rawParam.val : 0;
    if (/EYE(L|R)?OPEN$/.test(id)) {
      eyeCount += 1;
      eyeOpenSum += rawParam.calc === 'mult' ? val : 1 + val;
    } else if (/EYE(L|R)?SMILE$/.test(id)) {
      eyeSmile = Math.max(eyeSmile, val);
    } else if (/BROW(L|R)?Y$/.test(id)) {
      browY += val * 0.5;
    } else if (/BROW(L|R)?ANGLE$/.test(id)) {
      browAngle += val * 0.5;
    } else if (id.includes('MOUTHFORM')) {
      mouthForm = Math.abs(val) > Math.abs(mouthForm) ? val : mouthForm;
    } else if (id.includes('CHEEK') || id.includes('TERE')) {
      cheek = Math.max(cheek, val);
    } else if (id.includes('TEAR') || id.includes('NAMIDA')) {
      tear = Math.max(tear, val);
    } else if (id.includes('SHADOW') || id.includes('SHADE')) {
      shade = Math.max(shade, val);
    }
  }
  if (eyeCount > 0) eyeOpen = eyeOpenSum / eyeCount;

  const closedEyes = eyeOpen <= 0.55;
  const wideEyes = eyeOpen >= 1.2;
  const blush = cheek >= 0.35;
  const hasTear = tear >= 0.25;
  const smile = eyeSmile >= 0.45 || mouthForm >= 0.35;
  const frown = browY <= -0.22 || mouthForm <= -0.28 || shade >= 0.3;
  const surprised = wideEyes && !smile && browY >= 0.1;

  const tags: string[] = [];
  if (hasTear) tags.push('含泪');
  if (shade >= 0.3) tags.push('阴影压抑');
  if (blush) tags.push('脸红');
  if (closedEyes && smile) tags.push('闭眼笑');
  else if (closedEyes && frown) tags.push('闭眼苦闷');
  else if (closedEyes) tags.push('半闭/闭眼');
  else if (wideEyes && smile) tags.push('睁眼灿烂笑');
  else if (smile && frown) tags.push('苦笑/强颜');
  else if (smile) tags.push('微笑');
  else if (surprised) tags.push('睁眼惊讶');
  else if (browAngle <= -0.25 && frown) tags.push('皱眉严肃/不满');
  else if (frown) tags.push('垂眸低落');
  if (tags.length === 0) tags.push(name === 'default' ? '默认中性' : '微调中性');

  return {
    name,
    summary: tags.join('·'),
    closedEyes,
    blush,
    tear: hasTear,
    frown,
    smile,
    surprised,
  };
}

function parseMtnHeaderMeta(name: string, text: string): MotionSemanticMeta {
  const fpsMatch = /^\$fps=(\d+)/m.exec(text);
  const fiMatch = /^\$fadein=(\d+)/m.exec(text);
  const fps = fpsMatch?.[1] ? Math.max(1, Number.parseInt(fpsMatch[1], 10)) : 30;
  const fadeInMs = fiMatch?.[1] ? Number.parseInt(fiMatch[1], 10) : 30;
  let maxFrames = 0;
  let inspected = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith('#') || rawLine.startsWith('$')) continue;
    const eq = rawLine.indexOf('=');
    if (eq < 0) continue;
    const cols = rawLine.slice(eq + 1).split(',').length;
    if (cols > maxFrames) maxFrames = cols;
    inspected += 1;
    if (inspected >= 16) break;
  }
  const durationSec = maxFrames > 0 ? Math.round((maxFrames / fps) * 100) / 100 : 3.5;
  return { name, durationSec, fadeInMs };
}

/**
 * Inspect real cached `.exp.json` and `.mtn` files for `bundleKey`
 * (e.g. `001_school_winter-2023`). Returns `null` cleanly when not cached.
 */
export function loadCostumeLive2dSemantics(
  bundleKey: string,
  cacheRoot = path.resolve('cache'),
): CostumeLive2dSemantics | null {
  if (
    typeof bundleKey !== 'string' ||
    bundleKey === '' ||
    bundleKey === '.' ||
    bundleKey === '..' ||
    bundleKey.includes('\0') ||
    /[\\/]/.test(bundleKey) ||
    path.basename(bundleKey) !== bundleKey
  ) {
    return null;
  }

  const charaRoot = path.resolve(cacheRoot, 'assets', 'live2d', 'chara');
  const modelDir = path.resolve(charaRoot, bundleKey);
  const relToRoot = path.relative(charaRoot, modelDir);
  if (relToRoot === '' || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) return null;

  const modelJsonPath = path.join(modelDir, 'model.synthesized.json');
  if (!isReadableFile(modelJsonPath)) return null;

  let mtimeMs = 0;
  try {
    mtimeMs = statSync(modelJsonPath).mtimeMs;
  } catch {
    return null;
  }

  const cacheKey = `${path.resolve(cacheRoot)}::${bundleKey}`;
  const cached = semanticsCache.get(cacheKey);
  if (cached !== undefined && cached.mtimeMs === mtimeMs) return cached.result;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(modelJsonPath, 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;

  const expressions: Record<string, ExpressionSemantic> = {};
  const expList = Array.isArray(parsed.expressions) ? parsed.expressions : [];
  for (const exp of expList) {
    if (!isPlainRecord(exp)) continue;
    if (typeof exp.name !== 'string' || exp.name === '') continue;
    if (typeof exp.file !== 'string' || exp.file === '') continue;
    const abs = resolveContainedFile(modelDir, exp.file);
    if (abs === null || !isReadableFile(abs)) continue;
    try {
      const expData: unknown = JSON.parse(readFileSync(abs, 'utf8'));
      if (!isPlainRecord(expData)) continue;
      const params = Array.isArray(expData.params) ? expData.params : [];
      expressions[exp.name] = classifyExpressionParams(exp.name, params);
    } catch {
      // Ignore malformed expression file.
    }
  }

  const motions: Record<string, MotionSemanticMeta> = {};
  const motionGroups = isPlainRecord(parsed.motions) ? Object.entries(parsed.motions) : [];
  for (const [group, entries] of motionGroups) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const first: unknown = entries[0];
    if (!isPlainRecord(first) || typeof first.file !== 'string') continue;
    const abs = resolveContainedFile(modelDir, first.file);
    if (abs === null || !isReadableFile(abs)) continue;
    try {
      const text = readFileSync(abs, 'utf8');
      motions[group] = parseMtnHeaderMeta(group, text);
    } catch {
      // Ignore unreadable motion file.
    }
  }

  const result: CostumeLive2dSemantics = { bundleKey, expressions, motions };
  semanticsCache.set(cacheKey, { mtimeMs, result });
  return result;
}

/** Format curve-verified expression descriptions for a storyboard prompt. */
export function formatCurveVerifiedExpressions(
  expressions: readonly string[],
  semantics: CostumeLive2dSemantics | null | undefined,
  maxItems = 18,
): string | null {
  if (!semantics || Object.keys(semantics.expressions).length === 0) return null;
  const list = expressions.includes('default') ? expressions : ['default', ...expressions];
  return list
    .slice(0, maxItems)
    .map((name) => {
      const sem = semantics.expressions[name];
      if (!sem) return name;
      return `${name}(实测:${sem.summary})`;
    })
    .join(', ');
}

/** Format motion lengths so the LLM schedules valid mid-line `delaySec` swaps. */
export function formatMotionDurations(
  motions: readonly string[],
  semantics: CostumeLive2dSemantics | null | undefined,
  maxItems = 20,
): string {
  if (!semantics || Object.keys(semantics.motions).length === 0) return '';
  const items: string[] = [];
  for (const name of motions) {
    const meta = semantics.motions[name];
    if (!meta) continue;
    items.push(`${name}=${meta.durationSec}s`);
    if (items.length >= maxItems) break;
  }
  return items.length > 0 ? `  clipDurations: ${items.join(', ')}` : '';
}

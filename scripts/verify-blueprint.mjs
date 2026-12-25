#!/usr/bin/env node
/**
 * Lightweight contract verifier for BandoriTheater:
 * checks built schemas, API routes, 9 bands, 45 characters, 19 linter rules,
 * 7 Rust crates, and GPL-3.0-only license alignment across manifests.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const errors = [];
const assert = (cond, msg) => {
  if (!cond) errors.push(msg);
};

// 1. License alignment
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
assert(pkg.license === 'GPL-3.0-only', `package.json license is ${pkg.license}`);

const cargoToml = readFileSync(
  path.join(root, 'native', 'bandori-export-rs', 'Cargo.toml'),
  'utf8',
);
assert(cargoToml.includes('license = "GPL-3.0-only"'), 'Cargo.toml missing GPL-3.0-only license');

const licenseHead = readFileSync(path.join(root, 'LICENSE'), 'utf8').slice(0, 120);
assert(licenseHead.includes('GNU GENERAL PUBLIC LICENSE'), 'LICENSE is not GNU GPL v3');

// 2. Clean-room hygiene (never reference proprietary OPPOSans-R font in source)
for (const rel of ['src/renderer/theme/tokens.ts', 'config.example.yaml', '.env.example']) {
  const txt = readFileSync(path.join(root, rel), 'utf8');
  assert(!/OPPOSans-R\.ttf/i.test(txt), `${rel} must not reference OPPOSans-R.ttf`);
}

// 3. Built host contract checks (requires `npm run build:host`)
const hostOut = path.join(root, 'out-host');
if (!existsSync(path.join(hostOut, 'common', 'index.js'))) {
  errors.push('out-host not built — run `npm run build:host` first');
} else {
  const [{ BAND_PROFILES, CHARACTER_PROFILES }, { BANDORI_LINTER_RULES }, { VECTOR_INDEX_MAGIC }] =
    await Promise.all([
      import('../out-host/common/bandori/index.js'),
      import('../out-host/host/ai/bandoriLinter.js'),
      import('../out-host/host/rag/vectorIndex.js'),
    ]);
  assert(BAND_PROFILES.length === 9, `expected 9 bands, got ${BAND_PROFILES.length}`);
  assert(
    CHARACTER_PROFILES.length === 45,
    `expected 45 canonical characters, got ${CHARACTER_PROFILES.length}`,
  );
  assert(
    BANDORI_LINTER_RULES.length === 19,
    `expected 19 linter rules, got ${BANDORI_LINTER_RULES.length}`,
  );
  assert(VECTOR_INDEX_MAGIC === 'BDTH', `expected RAG magic BDTH, got ${VECTOR_INDEX_MAGIC}`);
}

// 4. Required 7 Rust crates
for (const crate of [
  'bandori-core',
  'bandori-media',
  'bandori-pipe',
  'bandori-audio',
  'bandori-bridge',
  'bandori-cli',
  'bandori-napi',
]) {
  assert(
    existsSync(path.join(root, 'native', 'bandori-export-rs', 'crates', crate, 'Cargo.toml')),
    `missing Rust crate ${crate}`,
  );
}

// 5. Required docs
for (const rel of [
  'README.md',
  'THIRD_PARTY_NOTICES.md',
  'docs/README.md',
  'docs/architecture.md',
  'docs/api.md',
  'docs/ai-script.md',
  'docs/assets.md',
  'docs/story-format.md',
  'docs/export-modes.md',
  'docs/deployment.md',
  'docs/troubleshooting.md',
  'docs/development.md',
]) {
  assert(existsSync(path.join(root, rel)), `missing doc ${rel}`);
}

if (errors.length > 0) {
  console.error('[verify:contracts] FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log(
  '[verify:contracts] OK (GPL-3.0-only, 9 bands, 45 chars, 19 rules, BDTH, 7 crates, 12 docs)',
);

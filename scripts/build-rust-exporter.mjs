#!/usr/bin/env node
/**
 * Build the native Rust 7-crate exporter workspace (`native/bandori-export-rs`).
 *
 * Defaults to `--release`. Passes through optional `--debug` / `--no-napi` flags.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const args = new Set(process.argv.slice(2));
const release = !args.has('--debug');
const manifestPath = path.resolve(process.cwd(), 'native', 'bandori-export-rs', 'Cargo.toml');

if (!existsSync(manifestPath)) {
  console.error(`[build:rust] Cargo manifest not found: ${manifestPath}`);
  process.exit(1);
}

const cargoArgs = ['build', '--manifest-path', manifestPath];
if (release) cargoArgs.push('--release');
if (args.has('--no-napi')) {
  cargoArgs.push('-p', 'bandori-cli');
} else {
  cargoArgs.push('-p', 'bandori-cli', '-p', 'bandori-napi');
}

const result = spawnSync('cargo', cargoArgs, { stdio: 'inherit', shell: false });
if (result.error) {
  console.error(`[build:rust] failed to invoke cargo: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const targetDir = path.resolve(
  process.cwd(),
  'native',
  'bandori-export-rs',
  'target',
  release ? 'release' : 'debug',
);
const cliBin = path.join(
  targetDir,
  process.platform === 'win32' ? 'bandori-export-rs.exe' : 'bandori-export-rs',
);
console.log(`[build:rust] built ${cliBin} (exists=${existsSync(cliBin)})`);

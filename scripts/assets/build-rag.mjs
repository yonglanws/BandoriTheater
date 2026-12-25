#!/usr/bin/env node
/**
 * Build the gitignored `'BDTH'` SQ8 RAG index (`cache/rag/corpus.sq8.bin`)
 * from official Bestdori scenario `.asset` files cached under
 * `cache/assets/scenario/`.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ingestGbpScenarioFile, Sq8VectorIndex } from '../../out-host/host/rag/index.js';

async function collectAssetFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectAssetFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.asset')) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  const root = process.cwd();
  const scenarioRoot = path.join(root, 'cache', 'assets', 'scenario');
  const outPath = path.join(root, 'cache', 'rag', 'corpus.sq8.bin');
  const files = (await collectAssetFiles(scenarioRoot)).sort();
  if (files.length === 0) {
    console.error(`No .asset files found under ${scenarioRoot}`);
    process.exitCode = 1;
    return;
  }

  const chunks = [];
  let parsedFiles = 0;
  for (const file of files) {
    const rel = path.relative(scenarioRoot, file).replace(/\\/g, '/');
    const region = rel.split('/')[0] || 'cn';
    const scenarioId = path.basename(file, '.asset').replace(/^Scenario/i, '');
    const storyType = rel.includes('/eventstory/')
      ? 'event'
      : rel.includes('/band/')
        ? 'band'
        : rel.includes('/main/')
          ? 'main'
          : 'other';
    try {
      const emitted = await ingestGbpScenarioFile(file, {
        region,
        scenarioId,
        storyType,
        includeSceneChunks: true,
        includeBanterChunks: true,
      });
      if (emitted.length > 0) {
        parsedFiles += 1;
        chunks.push(...emitted);
      }
    } catch {
      // Skip malformed or stub scenario files.
    }
  }

  // Deterministic lexical-only BDTH slab (dims=1 placeholder when no remote embedder).
  const index = new Sq8VectorIndex(1);
  const zeroVec = new Float32Array([0]);
  for (const chunk of chunks) {
    index.add({
      id: chunk.id,
      text: chunk.text,
      vector: zeroVec,
      metadata: chunk.metadata,
    });
  }
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await index.save(outPath);
  console.log(
    JSON.stringify(
      { files: files.length, parsedFiles, chunks: index.size, dims: index.dims, outPath },
      null,
      2,
    ),
  );
}

await main();

#!/usr/bin/env node
/**
 * Build the gitignored `'BDTH'` SQ8 RAG index (`cache/rag/corpus.sq8.bin` by default).
 *
 * Defaults (paths, persona dir, lore/dialogue dirs, includePersonas, cachePath,
 * embedding model/credentials) are loaded through the host config loader so
 * `config.yaml` and `.env` apply identically to host reads and index builds.
 * CLI flags override config defaults. Requires `npm run build:host` first.
 *
 * Pass `--embed` to populate dense SQ8 vectors (fails before touching any
 * existing output if no embedding endpoint is configured). Without `--embed`,
 * intentionally builds a deterministic lexical-only `'BDTH'` slab (`dims = 1`).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { loadBandoriConfig } from '../../out-host/host/config/index.js';
import {
  chunkDialogueArchiveText,
  chunkMoegirlLoreText,
  chunkPersonaMarkdown,
  computeChunkHash,
  embedChunksIncrementally,
  EmbeddingClient,
  ingestGbpScenarioFile,
  parseBuildRagArgs,
  resolveBuildRagOptions,
  Sq8VectorIndex,
} from '../../out-host/host/rag/index.js';

async function collectFiles(dir, predicate) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (/(?:^|[\\/])(?:pjsk|project[_ -]?sekai|sekai-story-search)(?:[\\/]|$)/i.test(full)) {
      continue;
    }
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full, predicate)));
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  const root = process.cwd();
  const { config } = loadBandoriConfig({ cwd: root });
  // Validate CLI flags and explicit --embed endpoint BEFORE reading sources or touching output.
  const opts = resolveBuildRagOptions({
    cli: parseBuildRagArgs(process.argv.slice(2)),
    config,
    cwd: root,
  });

  const chunks = [];
  const seenHashes = new Set();
  const seenIds = new Set();
  const counts = {
    scenarioFiles: 0,
    personaFiles: 0,
    loreFiles: 0,
    dialogueFiles: 0,
    canon_story: 0,
    dialogue_voice: 0,
    worldview_lore: 0,
    directing_precedent: 0,
    deduped: 0,
  };

  const pushChunk = (chunk) => {
    const hash =
      typeof chunk.metadata?.chunkHash === 'string'
        ? chunk.metadata.chunkHash
        : computeChunkHash(chunk.text);
    if (seenHashes.has(hash)) {
      counts.deduped += 1;
      return;
    }
    seenHashes.add(hash);
    let id = String(chunk.id);
    let suffix = 1;
    while (seenIds.has(id)) {
      suffix += 1;
      id = `${String(chunk.id)}~${suffix}`;
    }
    seenIds.add(id);
    const rawSource = chunk.metadata?.sourceFile;
    const sourceFile =
      typeof rawSource === 'string' && rawSource !== ''
        ? (path.isAbsolute(rawSource) ? path.relative(root, rawSource) : rawSource).replace(
            /\\/g,
            '/',
          )
        : undefined;
    const enriched = {
      id,
      text: chunk.text,
      metadata: {
        ...chunk.metadata,
        ...(sourceFile === undefined ? {} : { sourceFile }),
        chunkHash: hash,
      },
    };
    chunks.push(enriched);
    const sk = enriched.metadata.sourceKind;
    if (sk && sk in counts) counts[sk] += 1;
  };

  // 1. Official Bestdori .asset scenarios (namespace IDs by region)
  const scenarioFiles = (await collectFiles(opts.scenarioDir, (f) => f.endsWith('.asset'))).sort();
  for (const file of scenarioFiles) {
    const rel = path.relative(opts.scenarioDir, file).replace(/\\/g, '/');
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
        includeDirectingChunks: opts.includeDirecting,
      });
      if (emitted.length > 0) {
        counts.scenarioFiles += 1;
        for (const c of emitted) pushChunk({ ...c, id: `${region}:${c.id}` });
      }
    } catch {
      // Skip malformed or stub scenario files.
    }
  }

  // 2. Built-in persona markdown cards -> worldview_lore
  if (opts.includePersonas) {
    const personaFiles = (
      await collectFiles(opts.personaDir, (f) => f.toLowerCase().endsWith('.md'))
    ).sort();
    for (const file of personaFiles) {
      try {
        const md = await fs.readFile(file, 'utf8');
        const emitted = chunkPersonaMarkdown(md, { sourceFile: file });
        if (emitted.length > 0) {
          counts.personaFiles += 1;
          for (const c of emitted) pushChunk(c);
        }
      } catch {
        // Skip unreadable persona file.
      }
    }
  }

  // 3. Optional Moegirl wiki text -> worldview_lore
  for (const loreDir of opts.loreDirs) {
    const loreFiles = (
      await collectFiles(
        loreDir,
        (f) => f.toLowerCase().endsWith('.txt') && path.basename(path.dirname(f)) === '萌百',
      )
    ).sort();
    const targets =
      loreFiles.length > 0
        ? loreFiles
        : (
            await collectFiles(
              loreDir,
              (f) => f.toLowerCase().endsWith('.txt') && !path.basename(f).startsWith('_说明'),
            )
          ).sort();
    for (const file of targets) {
      try {
        const text = await fs.readFile(file, 'utf8');
        const emitted = chunkMoegirlLoreText(text, { sourceFile: file });
        if (emitted.length > 0) {
          counts.loreFiles += 1;
          for (const c of emitted) pushChunk(c);
        }
      } catch {
        // Skip unreadable lore file.
      }
    }
  }

  // 4. Optional CN dialogue archive -> dialogue_voice (`剧情/*.txt` or flat `*.txt`)
  for (const dlgDir of opts.dialogueDirs) {
    const dlgFiles = (
      await collectFiles(
        dlgDir,
        (f) => f.toLowerCase().endsWith('.txt') && path.basename(path.dirname(f)) === '剧情',
      )
    ).sort();
    const targets =
      dlgFiles.length > 0
        ? dlgFiles
        : (
            await collectFiles(
              dlgDir,
              (f) => f.toLowerCase().endsWith('.txt') && !path.basename(f).startsWith('_说明'),
            )
          ).sort();
    for (const file of targets) {
      try {
        const text = await fs.readFile(file, 'utf8');
        const emitted = chunkDialogueArchiveText(text, {
          sourceFile: file,
          windowSize: 7,
          stride: opts.dialogueStride,
          maxChunks: opts.maxDialogueChunksPerChar,
        });
        if (emitted.length > 0) {
          counts.dialogueFiles += 1;
          for (const c of emitted) pushChunk(c);
        }
      } catch {
        // Skip unreadable dialogue file.
      }
    }
  }

  if (chunks.length === 0) {
    throw new Error(
      'No chunks collected — check --scenario-dir / --persona-dir / --lore-dir / --dialogue-dir',
    );
  }

  let index;
  let embedStats = null;
  if (opts.embed) {
    const client = new EmbeddingClient({
      enabled: true,
      baseUrl: opts.embedBase,
      apiKey: opts.embedApiKey,
      model: opts.embedModel,
      dimensions: opts.embedDimensions,
      queryInstruct: opts.embedQueryInstruct,
    });
    const inc = await embedChunksIncrementally({
      chunks,
      embeddingClient: client,
      cacheDir: path.dirname(opts.outPath),
    });
    index = inc.index;
    embedStats = inc.stats;
  } else {
    index = new Sq8VectorIndex(1);
    for (const chunk of chunks) {
      index.add(chunk, null);
    }
  }

  await fs.mkdir(path.dirname(opts.outPath), { recursive: true });
  await index.save(opts.outPath);
  console.log(
    JSON.stringify(
      {
        ...counts,
        chunks: index.size,
        dims: index.dims,
        embeddedCount: index.embeddedCount,
        ...(embedStats === null ? {} : { incrementalCache: embedStats }),
        outPath: opts.outPath,
      },
      null,
      2,
    ),
  );
}

try {
  await main();
} catch (error) {
  console.error(`[build-rag] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

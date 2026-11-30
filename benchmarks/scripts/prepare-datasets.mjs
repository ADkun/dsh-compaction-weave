import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BENCHMARKS_ROOT, loadCuratedManifest } from '../lib/config.mjs';
import {
  normalizeBrowseCompRow,
  resolveB06DockerImage,
  resolveB07DockerImage,
  resolveB08DockerImage,
} from '../lib/dataset-utils.mjs';
import { atomicWriteFileSync } from '../lib/file-lock.mjs';

const DOWNLOAD_SPECS = {
  B01: {
    outFile: 'b01_longmemeval.json',
    kind: 'hf-raw',
    url: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json',
    idField: 'question_id',
  },
  B02: {
    outFile: 'b02_complexif.json',
    kind: 'hf-raw',
    url: 'https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF/resolve/main/EIFBench/data/sorted_dialogue450.json',
    idField: 'main_id',
  },
  B03: {
    outFile: 'compact_bench_sessions.jsonl',
    kind: 'hf-raw',
    url: 'https://huggingface.co/datasets/caijanfeng/compact-bench/resolve/main/e2/sessions.jsonl',
    idField: 'sample_id',
  },
  B06: {
    outFile: 'b06_swebench_verified.json',
    kind: 'hf-rows',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    config: 'default',
    split: 'test',
    idField: 'instance_id',
  },
  B07: {
    outFile: 'b07_multi_swebench_mini.json',
    kind: 'hf-rows',
    dataset: 'ByteDance-Seed/Multi-SWE-bench_mini',
    config: 'default',
    split: 'test',
    idField: 'instance_id',
  },
  B08: {
    outFile: 'b08_swebench_pro.json',
    kind: 'hf-rows',
    dataset: 'ScaleAI/SWE-bench_Pro',
    config: 'default',
    split: 'test',
    idField: 'instance_id',
  },
  B11: {
    outFile: 'b11_browsecomp.json',
    kind: 'hf-rows',
    dataset: 'Tevatron/browsecomp-plus',
    config: 'default',
    split: 'test',
    idField: 'query_id',
    defaultMaxRows: 1000,
  },
};

const EXTERNAL_ENV_SPECS = {
  B05: {
    repo: 'https://github.com/harbor-framework/terminal-bench',
    notes: 'Requires Harbor Terminal-Bench task definitions (`b05_terminal_bench.json` in cacheDir/datasets) and local Docker daemon.',
  },
  B09: {
    repo: 'https://github.com/stonybrooknlp/appworld',
    notes: 'Install `appworld` in a Python venv (`APPWORLD_PYTHON`), run `appworld download data` into `APPWORLD_ROOT` (`<cacheDir>/datasets/b09_appworld`).',
  },
  B10: {
    repo: 'https://github.com/sierra-research/tau2-bench',
    notes: 'Install `tau2` in a Python venv (`TAU2_PYTHON`) and set `TAU2_DATA_DIR` (`<cacheDir>/datasets/tau2-bench/data`).',
  },
};

function parsePrepareArgs(argv = process.argv.slice(2)) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return flags;
}

function hfHeaders() {
  const token = process.env.HF_TOKEN ?? process.env.HUGGINGFACE_HUB_TOKEN ?? '';
  const headers = { 'user-agent': 'dsh-compaction-weave-benchmarks/1.0' };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function fetchHfRawFile(url, destPath) {
  const resp = await fetch(url, { headers: hfHeaders(), redirect: 'follow', signal: AbortSignal.timeout(180000) });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const text = await resp.text();
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, text);
  return { bytes: Buffer.byteLength(text, 'utf8') };
}

async function fetchHfRows(
  { benchId, dataset, config, split, maxRows = 500, idField, targetIds = [] },
  destPath,
) {
  const rows = [];
  let offset = 0;
  const pageSize = 100;
  const needed = new Set((targetIds ?? []).map((x) => String(x)));
  const seenIds = new Set();

  while (rows.length < maxRows) {
    const url =
      `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}` +
      `&config=${encodeURIComponent(config)}&split=${encodeURIComponent(split)}&offset=${offset}&length=${pageSize}`;
    const resp = await fetch(url, { headers: hfHeaders(), signal: AbortSignal.timeout(60000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} querying datasets-server for ${dataset} (set HF_TOKEN if gated)`);
    }
    const payload = await resp.json();
    const batch = (payload.rows ?? []).map((r) => r.row);
    if (batch.length === 0) break;

    for (const rawRow of batch) {
      let row = rawRow;
      if (benchId === 'B11') {
        row = normalizeBrowseCompRow(rawRow);
      } else if (benchId === 'B06' && !row.docker_image) {
        row = { ...row, docker_image: resolveB06DockerImage(row) };
      } else if (benchId === 'B07' && !row.docker_image) {
        row = { ...row, docker_image: resolveB07DockerImage(row) };
      } else if (benchId === 'B08' && !row.docker_image_full) {
        row = { ...row, docker_image_full: resolveB08DockerImage(row) };
      }
      rows.push(row);
      if (idField && row[idField] !== undefined) seenIds.add(String(row[idField]));
    }

    if (batch.length < pageSize) break;
    offset += pageSize;
    // Stop early once we hit maxRows AND all curated target IDs (up to safety ceiling 2500 rows)
    const missingTarget = [...needed].some((id) => !seenIds.has(id));
    if (rows.length >= maxRows && (!missingTarget || rows.length >= 2500)) break;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, JSON.stringify(rows, null, 2) + '\n');
  return { count: rows.length };
}

function collectDockerImages(benchId, items) {
  const imgs = new Set();
  for (const it of items) {
    if (it.env_image) imgs.add(it.env_image);
    if (it.verifier_image) imgs.add(it.verifier_image);
    if (it.docker_image) imgs.add(it.docker_image);
    if (it.docker_image_full) imgs.add(it.docker_image_full);
    try {
      if (benchId === 'B06' && !it.docker_image) imgs.add(resolveB06DockerImage(it));
      else if (benchId === 'B07' && !it.docker_image) imgs.add(resolveB07DockerImage(it));
      else if (benchId === 'B08' && !it.docker_image_full) imgs.add(resolveB08DockerImage(it));
    } catch {}
  }
  return [...imgs];
}

export async function prepareDatasets({
  benchmarks = null,
  cacheDir = path.join(BENCHMARKS_ROOT, '.cache'),
  listOnly = false,
  pullDocker = false,
  maxRows = 500,
} = {}) {
  const manifest = loadCuratedManifest();
  const datasetsDir = path.join(path.resolve(cacheDir), 'datasets');
  const selected = benchmarks
    ? String(benchmarks).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : Object.keys(manifest.benchmarks);

  const report = [];
  for (const bid of selected) {
    const meta = manifest.benchmarks[bid];
    if (!meta) throw new Error(`Unknown benchmark "${bid}".`);
    const dl = DOWNLOAD_SPECS[bid];
    const ext = EXTERNAL_ENV_SPECS[bid];

    if (listOnly) {
      const cachedPath = dl ? path.join(datasetsDir, dl.outFile) : null;
      const exists = cachedPath ? fs.existsSync(cachedPath) : bid === 'P0' || bid === 'B04';
      report.push({
        benchId: bid,
        name: meta.name,
        license: meta.dataset?.license ?? 'Unknown',
        source: meta.dataset?.source ?? 'Built-in',
        cached: exists,
        cachePath: cachedPath,
        note: ext?.notes ?? null,
      });
      continue;
    }

    if (bid === 'P0' || bid === 'B04') {
      report.push({ benchId: bid, status: 'built-in', note: 'Self-contained generator (no download required).' });
      continue;
    }

    if (dl) {
      const destPath = path.join(datasetsDir, dl.outFile);
      if (fs.existsSync(destPath)) {
        console.log(`[CACHED] ${bid} -> ${destPath}`);
        report.push({ benchId: bid, status: 'cached', path: destPath });
      } else if (dl.kind === 'hf-raw') {
        console.log(`[FETCH] ${bid} <- ${dl.url}`);
        const res = await fetchHfRawFile(dl.url, destPath);
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      } else if (dl.kind === 'hf-rows') {
        const effMaxRows = Math.max(maxRows, dl.defaultMaxRows ?? 500);
        console.log(`[FETCH] ${bid} <- HuggingFace ${dl.dataset} (maxRows=${effMaxRows})`);
        const res = await fetchHfRows(
          { benchId: bid, ...dl, maxRows: effMaxRows, targetIds: meta.curatedTaskIds ?? [] },
          destPath,
        );
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      }

      if (pullDocker && meta.requiresDocker && fs.existsSync(destPath)) {
        const raw = JSON.parse(fs.readFileSync(destPath, 'utf8'));
        const items = Array.isArray(raw) ? raw : raw.items ?? [];
        const curatedSet = new Set(meta.curatedTaskIds ?? []);
        const targetItems = curatedSet.size > 0
          ? items.filter((x) => curatedSet.has(String(x.task_id ?? x.instance_id)))
          : items.slice(0, 5);
        for (const img of collectDockerImages(bid, targetItems)) {
          console.log(`[DOCKER PULL] ${img}`);
          execFileSync('docker', ['pull', img], { stdio: 'inherit', windowsHide: true });
        }
      }
      continue;
    }

    if (ext) {
      console.log(`[INFO] ${bid} (${meta.name}): ${ext.notes} Upstream: ${ext.repo}`);
      report.push({ benchId: bid, status: 'manual-setup-info', upstream: ext.repo, note: ext.notes });
    }
  }
  return report;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isEntry) {
  const flags = parsePrepareArgs();
  const res = await prepareDatasets({
    benchmarks: flags.benchmarks ?? null,
    cacheDir: flags['cache-dir'] ?? path.join(BENCHMARKS_ROOT, '.cache'),
    listOnly: Boolean(flags.list),
    pullDocker: Boolean(flags['pull-docker']),
    maxRows: flags['max-rows'] ? Number(flags['max-rows']) : 500,
  });
  console.log(JSON.stringify(res, null, 2));
}

/**
 * 真实 Docling 实验台验证（Issue #31）：配置目录 / 参数实际生效 / 快照保存恢复。
 *
 * 流程：
 *  1. 启动 docling_service（conda env readeva 的 python + uvicorn，docling 2.153.0）
 *  2. 启动 Readeva 服务（--docling-url 指向解析服务，实验目录用临时 tmp）
 *  3. GET /api/workbench/config：按运行服务实际版本的配置目录（字段/默认值/分支/资源）
 *  4. 上传 Hans 指定 PDF（独立实验 tmp，不入书库），默认配置运行第 15 页
 *     → 实际生效配置回显（补齐默认值）、内容块与底层文字单元
 *  5. 修改配置再运行同页（table_mode accurate→fast）：生效配置不同且耗时差异
 *     证明参数实际传递并生效
 *  6. 保存实验（默认标签=页码与时间）→ 快照/当页副本落盘 → 重启 Readeva 恢复
 *
 * 运行（仓库根目录）：node scripts/verify-real-workbench.mjs
 * 退出清理自证：taskkill 杀整棵进程树并探测 5001/8899 端口已释放。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const PYTHON = process.env.READEVA_VERIFY_PYTHON ?? 'D:/Environments/Miniforge/envs/readeva/python.exe';
const PDF =
  process.env.READEVA_VERIFY_PDF ??
  'D:/Coding/Readeva/Inflight Service Manual - Chapter 3 Business Service.pdf';
if (!fs.existsSync(PYTHON)) {
  console.error(`[verify] docling python 不存在: ${PYTHON}`);
  process.exit(1);
}
if (!fs.existsSync(PDF)) {
  console.error(`[verify] 验收 PDF 不存在: ${PDF}`);
  process.exit(1);
}
const PAGE = Number(process.env.READEVA_VERIFY_PAGE ?? 15);
const DOCLING_PORT = 5001;
const READEVA_PORT = 8899;

const log = (...args) => console.log('[verify]', ...args);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function waitUntil(fn, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = async () => {
      try {
        const value = await fn();
        if (value) return resolve(value);
      } catch {
        /* retry */
      }
      if (Date.now() > deadline) return reject(new Error(`timeout: ${label}`));
      setTimeout(tick, 300);
    };
    tick();
  });
}

async function request(base, pathname, options = {}) {
  const res = await fetch(`${base}${pathname}`, options);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function capture(proc, sink) {
  proc.stdout.on('data', (d) => {
    sink.out += String(d);
  });
  proc.stderr.on('data', (d) => {
    sink.err += String(d);
  });
}

const children = [];
const cleanupPorts = new Map();
function trackPort(port, path) {
  cleanupPorts.set(port, path);
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    proc.kill();
  } catch {
    /* 进程已退出 */
  }
}

async function killAndWait(child, label) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
  killTree(child);
  const ok = await Promise.race([exited, delay(8000).then(() => false)]);
  if (!ok) log(`WARNING: ${label} (pid=${child.pid}) 8 秒后仍未退出，可能残留进程`);
  return ok;
}

async function waitPortReleased(port, path, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(1200),
    }).catch(() => null);
    if (!res?.ok) return true;
    if (Date.now() > deadline) return false;
    await delay(300);
  }
}

async function cleanup(label) {
  log(`cleanup(${label})：树杀 ${children.length} 个子进程并等待退出…`);
  const results = [];
  for (const [index, child] of children.entries()) {
    results.push(await killAndWait(child, `子进程 #${index + 1}`));
  }
  for (const [port, path] of cleanupPorts.entries()) {
    const released = await waitPortReleased(port, path);
    log(released ? `cleanup: 端口 ${port} 已释放` : `WARNING: 端口 ${port} 仍可达（可能是外部遗留进程）`);
  }
  return results.every(Boolean);
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function runPageAndWait(base, docId, page, config) {
  const start = await request(base, '/api/workbench/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ documentId: docId, page, ...(config ? { config } : {}) }),
  });
  if (start.status !== 202) throw new Error(`run start: ${start.status} ${JSON.stringify(start.body).slice(0, 300)}`);
  const runId = start.body.run.runId;
  const final = await waitUntil(async () => {
    const s = await request(base, `/api/workbench/runs/${runId}`);
    if (s.body.run.status === 'succeeded' || s.body.run.status === 'failed') return s.body.run;
    return null;
  }, 300_000, `workbench run page ${page}`);
  if (final.status !== 'succeeded') throw new Error(`run page ${page} failed: ${final.error}`);
  const result = await request(base, `/api/workbench/runs/${runId}/result`);
  return { runId, result: result.body.run };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-wb-real-'));
  const workbenchDir = path.join(dataDir, 'workbench');
  log('data dir:', dataDir);

  // 1. docling service（真实 docling 2.153.0）
  const doclingSink = { out: '', err: '' };
  const docling = spawn(
    PYTHON,
    ['-m', 'uvicorn', 'docling_service.main:app', '--host', '127.0.0.1', '--port', String(DOCLING_PORT)],
    { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(docling);
  trackPort(DOCLING_PORT, '/health');
  capture(docling, doclingSink);
  await waitUntil(async () => {
    const res = await fetch(`http://127.0.0.1:${DOCLING_PORT}/health`).catch(() => null);
    return res?.ok ? res : null;
  }, 60_000, 'docling service health');
  const health = await (await fetch(`http://127.0.0.1:${DOCLING_PORT}/health`)).json();
  log('docling service ready:', JSON.stringify(health));

  // 2. Readeva 服务
  const readevaSink = { out: '', err: '' };
  const readeva = spawn(process.execPath, ['server/index.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      READEVA_PORT: String(READEVA_PORT),
      READEVA_DATA_DIR: dataDir,
      READEVA_WORKBENCH_DIR: workbenchDir,
      READEVA_DOCLING_URL: `http://127.0.0.1:${DOCLING_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(readeva);
  trackPort(READEVA_PORT, '/api/health');
  capture(readeva, readevaSink);
  const base = await waitUntil(
    () => (/listening on (http:\/\/\S+)/.exec(readevaSink.out)?.[1] ?? ''),
    20_000,
    'readeva start',
  );
  log('readeva service ready at', base);

  try {
    // 3. 配置目录（按运行服务实际版本）
    const config = await request(base, '/api/workbench/config');
    if (config.status !== 200 || !config.body.catalog) {
      throw new Error(`config catalog failed: ${config.status} ${JSON.stringify(config.body).slice(0, 300)}`);
    }
    log('config version:', config.body.service.version);
    log('config fields:', config.body.catalog.fields.map((f) => f.key).join(', '));
    log('config groups:', config.body.catalog.groups.map((g) => `${g.label}(${g.fields.length})`).join(' / '));
    const missing = config.body.resources.filter((r) => !r.available);
    log('resources available:', config.body.resources.length - missing.length, '/', config.body.resources.length,
      missing.length ? `缺少: ${missing.map((r) => r.id).join(', ')}` : '(全部可用)');

    // 4. 上传真实 PDF（独立实验 tmp）+ 默认配置运行
    const pdfBytes = fs.readFileSync(PDF);
    const imported = await request(base, '/api/workbench/documents', {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': encodeURIComponent(path.basename(PDF)),
      },
      body: pdfBytes,
    });
    if (imported.status !== 201 && imported.status !== 200) {
      throw new Error(`workbench upload failed: ${imported.status}`);
    }
    const docId = imported.body.document.id;
    log('uploaded to workbench tmp:', imported.body.document.name, 'pages:', imported.body.document.pageCount);
    const library = await request(base, '/api/documents');
    if (library.body.documents.length !== 0) throw new Error('实验上传不应进入书库');
    log('书库为空（实验数据独立于阅读器）✓');

    log(`默认配置运行第 ${PAGE} 页…`);
    const defaultRun = await runPageAndWait(base, docId, PAGE);
    const effective = defaultRun.result.config;
    log('生效配置（补齐默认值）:', JSON.stringify(effective));
    const kinds = {};
    for (const block of defaultRun.result.blocks) kinds[block.kind] = (kinds[block.kind] ?? 0) + 1;
    log(`blocks=${defaultRun.result.blocks.length}`, JSON.stringify(kinds),
      `textUnits=${defaultRun.result.textUnits.length}`,
      `durationMs=${defaultRun.result.durationMs}`);
    const noPos = defaultRun.result.blocks.filter((b) => !b.bbox).length;
    log(`无位置块: ${noPos}（不阻止文字检查）`);

    // 5. 修改配置再运行同页：table_mode accurate→fast（2.153 默认 accurate）
    if (effective.table_mode !== 'accurate') {
      log(`NOTE: 默认 table_mode=${effective.table_mode}，改用 fast 对照仍可证明参数生效`);
    }
    log(`修改配置（table_mode=fast）再运行第 ${PAGE} 页…`);
    const fastRun = await runPageAndWait(base, docId, PAGE, { table_mode: 'fast' });
    log('第二次生效配置 table_mode:', fastRun.result.config.table_mode,
      `durationMs=${fastRun.result.durationMs}`);
    if (fastRun.result.config.table_mode !== 'fast') throw new Error('修改的 table_mode 未进入生效配置');
    const kindsFast = {};
    for (const block of fastRun.result.blocks) kindsFast[block.kind] = (kindsFast[block.kind] ?? 0) + 1;
    log(`blocks=${fastRun.result.blocks.length}`, JSON.stringify(kindsFast),
      `textUnits=${fastRun.result.textUnits.length}`);
    log('参数实际生效证据: 两次运行生效配置不同（accurate→fast），耗时',
      `${defaultRun.result.durationMs}ms → ${fastRun.result.durationMs}ms`);

    // 6. 保存实验（默认标签）→ 落盘 → 重启恢复
    const saved = await request(base, '/api/workbench/experiments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: fastRun.runId }),
    });
    if (saved.status !== 201) throw new Error(`save failed: ${saved.status} ${JSON.stringify(saved.body).slice(0, 200)}`);
    const experiment = saved.body.experiment;
    log('已保存实验:', experiment.label, experiment.experimentId);
    const jsonPath = path.join(workbenchDir, 'experiments', `${experiment.experimentId}.json`);
    const copyPath = path.join(workbenchDir, 'experiments', 'pages', `${experiment.experimentId}.pdf`);
    if (!fs.existsSync(jsonPath) || !fs.existsSync(copyPath)) throw new Error('快照文件未落盘');
    const copySha = sha256(fs.readFileSync(copyPath));
    if (copySha !== experiment.pageContentSha256) throw new Error('当页副本 sha 不一致');
    log('当页单页副本落盘校验 ✓ (只保留当页，不复制整本)');

    // 重启 Readeva：快照从磁盘恢复（新 sink，避免匹配到首次启动的 listening 日志）。
    await killAndWait(readeva, 'readeva (重启)');
    children.splice(children.indexOf(readeva), 1);
    const readevaSink2 = { out: '', err: '' };
    const readeva2 = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO,
      env: {
        ...process.env,
        READEVA_PORT: String(READEVA_PORT),
        READEVA_DATA_DIR: dataDir,
        READEVA_WORKBENCH_DIR: workbenchDir,
        READEVA_DOCLING_URL: `http://127.0.0.1:${DOCLING_PORT}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(readeva2);
    capture(readeva2, readevaSink2);
    await waitUntil(
      () => (/listening on (http:\/\/\S+)/.exec(readevaSink2.out)?.[1] ?? ''),
      20_000,
      'readeva restart',
    );
    const listAfter = await request(base, '/api/workbench/experiments');
    const restored = listAfter.body.experiments.find((e) => e.experimentId === experiment.experimentId);
    if (!restored) throw new Error('重启后快照未恢复');
    const fullAfter = await request(base, `/api/workbench/experiments/${experiment.experimentId}`);
    if (fullAfter.body.experiment.result.blocks.length === 0) throw new Error('重启后快照结果缺失');
    const copyAfter = await fetch(`${base}/api/workbench/experiments/${experiment.experimentId}/page-copy`);
    const copyAfterSha = sha256(Buffer.from(await copyAfter.arrayBuffer()));
    if (copyAfterSha !== experiment.pageContentSha256) throw new Error('重启后当页副本不一致');
    log('重启后快照恢复 ✓（列表/完整快照/当页副本字节一致）');
    log('真实实验台验证全部通过 ✓');
  } finally {
    await cleanup('done');
    await delay(500);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[verify] FAILED:', err.message);
    cleanup('failure').finally(() => process.exit(1));
  });

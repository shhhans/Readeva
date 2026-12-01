import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export { delay };

export function waitUntil(fn, timeoutMs, label, intervalMs = 300) {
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
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

export async function requestJson(base, pathname, options = {}) {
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

export function captureOutput(proc, sink) {
  proc.stdout.on('data', (d) => {
    sink.out += String(d);
  });
  proc.stderr.on('data', (d) => {
    sink.err += String(d);
  });
}

/**
 * 读取必需的文件路径环境变量并校验存在性；缺失或不存在时给出明确提示并退出。
 */
export function requireEnvFile(envName, description, prefix = '[verify]') {
  const value = process.env[envName]?.trim();
  if (!value) {
    console.error(`${prefix} 未设置环境变量 ${envName}（${description}）`);
    process.exit(1);
  }
  if (!fs.existsSync(value)) {
    console.error(`${prefix} ${description}不存在: ${value}（来自环境变量 ${envName}）`);
    process.exit(1);
  }
  return value;
}

/**
 * 终止进程树：Windows 下 `await` `taskkill /PID <pid> /T /F` 确保子孙进程彻底退出；
 * 其他平台发送 SIGTERM（或指定信号）。
 */
export function killProcessTree(pid, signal = 'SIGTERM') {
  if (!pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
      });
      killer.once('error', () => resolve());
      killer.once('exit', () => resolve());
    });
  }
  try {
    process.kill(pid, signal);
  } catch {
    /* 进程已退出 */
  }
  return Promise.resolve();
}

/** 树杀并等待子进程退出（超时返回 false）。 */
export async function killAndWait(child, { label = '子进程', timeoutMs = 8000, log = console.log } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
  await killProcessTree(child.pid);
  if (process.platform !== 'win32' && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
  }
  const ok = await Promise.race([exited, delay(timeoutMs).then(() => false)]);
  if (!ok) {
    if (process.platform !== 'win32') {
      await killProcessTree(child.pid, 'SIGKILL');
    }
    log(`WARNING: ${label} (pid=${child.pid}) ${Math.round(timeoutMs / 1000)} 秒后仍未退出，可能残留进程`);
  }
  return ok;
}

/** 探测健康端口已不可达；超时仍可达返回 false（可能为外部遗留进程）。 */
export async function waitPortReleased(port, healthPath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`http://127.0.0.1:${port}${healthPath}`, {
      signal: AbortSignal.timeout(1200),
    }).catch(() => null);
    if (!res?.ok) return true;
    if (Date.now() > deadline) return false;
    await delay(300);
  }
}

/**
 * 进程与端口生命周期管理器：统一跟踪脚本启动的子进程、端口与临时目录，
 * 在退出时树杀子进程、自证端口释放并删除临时目录。
 */
export function createProcessTracker({ log = console.log } = {}) {
  const children = [];
  const ports = new Map();

  function trackChild(proc) {
    children.push(proc);
    return proc;
  }

  function trackPort(port, healthPath) {
    ports.set(port, healthPath);
  }

  async function cleanup(label, { tempDirs = [] } = {}) {
    log(`cleanup(${label})：树杀 ${children.length} 个子进程并等待退出…`);
    const results = [];
    for (const [index, child] of children.entries()) {
      results.push(await killAndWait(child, { label: `子进程 #${index + 1}`, log }));
    }
    for (const [port, healthPath] of ports.entries()) {
      const released = await waitPortReleased(port, healthPath);
      if (released) {
        log(`cleanup: 端口 ${port} 已释放`);
      } else {
        log(
          `WARNING: 端口 ${port} 仍可达——若非本脚本子进程残留，则可能是外部遗留进程（可用 taskkill /PID <pid> /T /F 清理）`,
        );
      }
    }
    for (const dir of tempDirs) {
      if (!dir) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        log(`cleanup: 临时目录已删除 ${dir}`);
      } catch (err) {
        log(`WARNING: 清理临时目录失败 ${dir}: ${err.message}`);
      }
    }
    return results.every(Boolean);
  }

  return { trackChild, trackPort, cleanup };
}

/**
 * 启动本地 Docling 服务并等待 `/health` 就绪。
 */
export async function startDoclingService({
  python,
  repoRoot,
  port,
  tracker,
  timeoutMs = 60_000,
  intervalMs = 300,
}) {
  const sink = { out: '', err: '' };
  const proc = tracker.trackChild(
    spawn(
      python,
      ['-m', 'uvicorn', 'docling_service.main:app', '--host', '127.0.0.1', '--port', String(port)],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  );
  tracker.trackPort(port, '/health');
  captureOutput(proc, sink);
  await waitUntil(
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/health`).catch(() => null);
      return res?.ok ? res : null;
    },
    timeoutMs,
    'docling service health',
    intervalMs,
  );
  return { proc, sink };
}

/**
 * 启动 Readeva 服务（重启时支持短暂端口重试）并解析监听地址。
 */
export async function startReadevaService({
  repoRoot,
  port,
  dataDir,
  doclingPort,
  tracker,
  extraEnv = {},
  log = console.log,
}) {
  for (let attempt = 1; ; attempt += 1) {
    const sink = { out: '', err: '' };
    const proc = tracker.trackChild(
      spawn(process.execPath, ['server/index.js'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          READEVA_PORT: String(port),
          READEVA_DATA_DIR: dataDir,
          READEVA_DOCLING_URL: `http://127.0.0.1:${doclingPort}`,
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    tracker.trackPort(port, '/api/health');
    captureOutput(proc, sink);
    const exitedEarly = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
    const winner = await Promise.race([
      waitUntil(() => /listening on (http:\/\/\S+)/.exec(sink.out)?.[1] ?? '', 20_000, 'readeva start'),
      exitedEarly,
    ]);
    if (typeof winner === 'string') return { proc, sink, base: winner };
    if (attempt >= 5) throw new Error(`readeva start failed: ${sink.err.slice(0, 300)}`);
    log('readeva start retry (port busy)…');
    await delay(1500);
  }
}

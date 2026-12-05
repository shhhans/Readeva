// 分片负载均衡：确定性按文件时长分组（Issue #69 性能优化）。
//
// 原生 `--shard` 按文件名顺序切分、无法在不重命名文件的前提下按实测时长均衡；
// 本脚本以 Playwright 自身发现（`playwright test --list --reporter=json`）为枚举真值
// ——与 testDir/testMatch 的任何配置（含全部默认扩展名 js/cjs/mjs/jsx/cjsx/mjsx/ts/cts/mts/tsx）
// 天然一致，新增 spec 自动纳入，无遗漏无重复（无用例的空测试文件天然不进分片，
// Playwright 对其也无内容可运行）——再依据 scripts/shard-durations.json 的实测权重做
// LPT（最长处理时间优先放入最轻分片）分组，Windows/Linux 各自独立均衡。
// 输出分片的文件清单供 `npm test -- $(cat <file>)` 使用。
//
// 用法：
//   node scripts/shard-tests.mjs --os <windows|linux> --shard <1..N> --total <N> [--out <file>]
//   node scripts/shard-tests.mjs --os <windows|linux> --total <N> --verify [--json]
//   可选：--config <file>（默认 playwright.config.js）、--manifest <file>（默认 scripts/shard-durations.json）
//
// 核验：`--verify` 断言并集 == 发现全集且无重复；建议在改动分片数/清单后运行
// `npx playwright test --list` 全量与逐分片并集核验（见 docs/testing.md「CI 分片」）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PLAYWRIGHT_CLI = path.join(REPO_ROOT, 'node_modules', '@playwright', 'test', 'cli.js');

function fail(message) {
  console.error(`[shard-tests] ${message}`);
  process.exit(1);
}

// CODING_STANDARDS §2：CLI 参数 fail-fast。
function parseArgs(argv) {
  const args = { total: 4 };
  const flags = new Set(['verify', 'json']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) fail(`未知参数: ${arg}`);
    const key = arg.slice(2);
    if (flags.has(key)) {
      args[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) fail(`参数 --${key} 缺少取值`);
    args[key] = value;
    i += 1;
  }
  if (args.os !== 'windows' && args.os !== 'linux') fail('--os 必须为 windows 或 linux');
  if (!Number.isInteger(Number(args.total)) || Number(args.total) < 1) fail('--total 必须为正整数');
  args.total = Number(args.total);
  if (args.verify !== true) {
    if (!/^\d+$/.test(String(args.shard ?? ''))) fail('--shard 必须为正整数');
    args.shard = Number(args.shard);
    if (args.shard < 1 || args.shard > args.total) fail(`--shard 必须在 1..${args.total}`);
  }
  return args;
}

const toPosix = (p) => p.split(path.sep).join('/');

const pathToFileUrl = (p) => 'file:///' + toPosix(p).replace(/^\/+/, '');

/** 读配置的 testDir（相对配置文件目录解析），用于把 --list 报告的相对路径归一化。 */
async function resolveTestDirBase(configPath) {
  const config = (await import(pathToFileUrl(configPath))).default;
  return path.resolve(path.dirname(configPath), config.testDir ?? 'tests/e2e');
}

/** 以 Playwright 自身发现（--list）为真值枚举测试文件：与 testDir/testMatch 的任何配置天然一致。 */
async function discoverTestFiles(configPath) {
  const testDirBase = await resolveTestDirBase(configPath);
  if (!fs.existsSync(PLAYWRIGHT_CLI)) fail(`未找到 Playwright CLI: ${PLAYWRIGHT_CLI}（先 npm ci）`);
  let stdout;
  try {
    stdout = execFileSync(
      process.execPath,
      [PLAYWRIGHT_CLI, 'test', '--list', '--reporter=json', `--config=${configPath}`],
      { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (error) {
    fail(
      `Playwright --list 失败（配置或用例文件错误？）\n${String(error.stdout ?? '').slice(-1500)}${String(error.stderr ?? '').slice(-400)}`,
    );
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    fail('Playwright --list --reporter=json 输出无法解析为 JSON');
  }
  if (report.errors?.length) {
    fail(
      `Playwright --list 报告 ${report.errors.length} 个错误:\n${report.errors
        .map((e) => String(e.message ?? '').split('\n')[0])
        .join('\n')}`,
    );
  }
  const files = new Set();
  (function walk(suite) {
    if (!suite) return;
    if (suite.file) files.add(toPosix(path.relative(REPO_ROOT, path.resolve(testDirBase, suite.file))));
    for (const child of suite.suites ?? []) walk(child);
  })(Array.isArray(report.suites) ? { suites: report.suites } : {});
  if (files.size === 0) fail('Playwright --list 未发现任何测试文件');
  return [...files].sort();
}

function loadWeights(manifestPath, os) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.default?.[os] || typeof manifest.files !== 'object') {
    fail(`清单 ${manifestPath} 缺少 default.${os} 或 files`);
  }
  return { manifest, weight: (file) => manifest.files[file]?.[os] ?? manifest.default[os] };
}

/** LPT：按 (权重降序, 路径升序) 逐个放入当前最轻分片（并列取最小索引），确定性结果。 */
function buildGroups(files, weightOf, total) {
  const sorted = [...files].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : a > b ? 1 : 0));
  const groups = Array.from({ length: total }, () => ({ files: [], weight: 0 }));
  for (const file of sorted) {
    let lightest = 0;
    for (let i = 1; i < total; i++) {
      if (groups[i].weight < groups[lightest].weight) lightest = i;
    }
    groups[lightest].files.push(file);
    groups[lightest].weight += weightOf(file);
  }
  for (const group of groups) group.files.sort();
  return groups;
}

const args = parseArgs(process.argv.slice(2));
const configPath = args.config
  ? path.resolve(REPO_ROOT, args.config)
  : path.join(REPO_ROOT, 'playwright.config.js');
if (!fs.existsSync(configPath)) fail(`配置文件不存在: ${configPath}`);
const files = await discoverTestFiles(configPath);
const manifestPath = args.manifest
  ? path.resolve(REPO_ROOT, args.manifest)
  : path.join(REPO_ROOT, 'scripts/shard-durations.json');
const { manifest, weight } = loadWeights(manifestPath, args.os);

// 清单可见性：未知文件走默认权重（自动纳入），过期条目仅告警不影响覆盖。
const enumerated = new Set(files);
const unknown = files.filter((f) => manifest.files[f]?.[args.os] === undefined);
const stale = Object.keys(manifest.files).filter((f) => !enumerated.has(f));
if (unknown.length)
  console.error(`[shard-tests] 使用默认权重 ${manifest.default[args.os]}s 的新文件: ${unknown.join(', ')}`);
if (stale.length) console.error(`[shard-tests] 清单过期条目（文件已不存在，忽略）: ${stale.join(', ')}`);

const groups = buildGroups(files, weight, args.total);

if (args.verify) {
  const union = [...new Set(groups.flatMap((g) => g.files))];
  const overlaps = groups.flatMap((g, i) =>
    g.files.filter((f) => groups.slice(0, i).some((h) => h.files.includes(f))),
  );
  if (union.length !== files.length || overlaps.length > 0) {
    console.error(`[shard-tests] 核验失败: 并集 ${union.length}/${files.length}, 重复 ${overlaps.length}`);
    process.exit(1);
  }
  const summary = groups.map((g, i) => `shard${i + 1}=${g.files.length}文件/${g.weight}s`);
  console.error(
    `[shard-tests] --verify 通过 (${args.os}): 并集=${union.length} 全集=${files.length} 无重复; ${summary.join(', ')}`,
  );
  if (args.json) console.log(JSON.stringify({ os: args.os, files, groups }, null, 1));
} else {
  const group = groups[args.shard - 1];
  const listing = group.files.join('\n') + '\n';
  if (args.out) {
    fs.writeFileSync(path.resolve(REPO_ROOT, args.out), listing, { encoding: 'utf8', flag: 'w' });
    console.error(
      `[shard-tests] ${args.os} shard ${args.shard}/${args.total}: ${group.files.length} 文件, 权重 ${group.weight}s → ${args.out}`,
    );
  } else {
    process.stdout.write(listing);
  }
}

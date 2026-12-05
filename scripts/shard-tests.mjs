// 分片负载均衡：确定性按文件时长分组（Issue #69 性能优化）。
//
// 原生 `--shard` 按文件名顺序切分、无法在不重命名文件的前提下按实测时长均衡；
// 本脚本按 Playwright 默认发现机制枚举测试文件（新增 spec 自动纳入，无遗漏无重复），
// 依据 scripts/shard-durations.json 的实测权重做 LPT（最长处理时间优先放入最轻分片）分组，
// Windows/Linux 各自独立均衡。输出分片的文件清单供 `npm test -- $(cat <file>)` 使用。
//
// 用法：
//   node scripts/shard-tests.mjs --os <windows|linux> --shard <1..N> --total <N> [--out <file>]
//   node scripts/shard-tests.mjs --os <windows|linux> --total <N> --verify [--json]
//   可选：--root <dir>（默认读 playwright.config.js 的 testDir）、--manifest <file>（默认 scripts/shard-durations.json）
//
// 核验：`--verify` 断言并集 == 枚举全集且无重复；建议在改动分片数/清单后运行
// `npx playwright test --list` 全量与逐分片并集核验（见 docs/testing.md「CI 分片」）。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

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

/** 读取 playwright.config.js 的 testDir，保证与 Playwright 实际发现范围一致；--root 覆盖仅用于沙箱演练。 */
async function resolveTestDir(args) {
  if (args.root) return path.resolve(REPO_ROOT, args.root);
  const config = (await import(pathToFileUrl(path.join(REPO_ROOT, 'playwright.config.js')))).default;
  if (config.testMatch) {
    fail('playwright.config.js 设置了自定义 testMatch；scripts/shard-tests.mjs 的枚举规则需同步更新');
  }
  return path.resolve(REPO_ROOT, config.testDir ?? 'tests/e2e');
}

const pathToFileUrl = (p) => 'file:///' + toPosix(p).replace(/^\/+/, '');

/** 枚举测试文件（Playwright 默认 testMatch 对 JS 的形态：spec/test 后缀的 [cm]js）。 */
function enumerateSpecFiles(root) {
  const found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(spec|test)\.[cm]?js$/.test(entry.name))
        found.push(toPosix(path.relative(REPO_ROOT, full)));
    }
  })(root);
  return found.sort();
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
const testDir = await resolveTestDir(args);
if (!fs.existsSync(testDir)) fail(`testDir 不存在: ${testDir}`);
const files = enumerateSpecFiles(testDir);
if (files.length === 0) fail(`在 ${testDir} 未枚举到任何 spec 文件`);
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

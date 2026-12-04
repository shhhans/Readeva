// Readeva pre-commit gate implementation, executed via the .githooks/pre-commit shim.
// Contract:
// - Any staged change -> `npm run check` (Biome). The hook never rewrites the
//   workspace; on failure it suggests `npm run format` and exits non-zero.
// - Staged *.py under docling_service/ or tests/python/ -> `ruff check` +
//   `ruff format --check` over both directories. Prefers a local `ruff` binary and
//   falls back to the CI-pinned `uvx ruff==0.17.6`.
// - Missing tools or any check failure -> explicit non-zero exit (commit blocked).
// - Staged paths are read NUL-delimited (-z), so deletions and paths with spaces
//   are handled without shell parsing.
import { spawnSync } from 'node:child_process';
import process from 'node:process';

const PY_SCOPES = ['docling_service', 'tests/python'];
const UVX_RUFF_SPEC = 'ruff==0.17.6';
// npm is a .cmd shim on Windows and needs a shell; POSIX targets resolve npm via shebang.
const USE_SHELL = process.platform === 'win32';

function fail(messages) {
  for (const message of messages) {
    if (message) console.error(`[pre-commit] ${message}`);
  }
  process.exit(1);
}

function gitOut(args) {
  const res = spawnSync('git', args, { encoding: 'buffer' });
  if (res.error || res.status !== 0) {
    fail([
      `\`git ${args.join(' ')}\` failed${res.status !== null ? ` (exit ${res.status})` : ''}.`,
      res.stderr ? res.stderr.toString().trim() : '',
    ]);
  }
  return res.stdout.toString();
}

function toolStatus(command, args) {
  const res = spawnSync(command, args, { encoding: 'buffer', shell: USE_SHELL });
  return res.error ? 1 : (res.status ?? 1);
}

// Repo root is passed by the .githooks/pre-commit shim (argv[2], already resolved
// there); the fallback keeps direct manual runs (`node scripts/hooks/pre-commit.mjs`)
// correct from any subdirectory.
const repoRoot = process.argv[2] || gitOut(['rev-parse', '--show-toplevel']).trim();

const staged = gitOut(['diff', '--cached', '--name-only', '-z'])
  .split('\0')
  .filter((entry) => entry.length > 0);

if (staged.length === 0) {
  // Nothing staged (e.g. `git commit --amend` without new changes): nothing to gate.
  process.exit(0);
}

console.log(`[pre-commit] ${staged.length} staged path(s); running \`npm run check\` ...`);
const check = spawnSync('npm', ['run', 'check'], {
  cwd: repoRoot,
  stdio: 'inherit',
  shell: USE_SHELL,
});
if (check.error) fail([`failed to execute \`npm\`: ${check.error.message}`]);
if (check.status !== 0) {
  fail([
    '`npm run check` failed — commit blocked.',
    'Hint: run `npm run format`, re-stage the fixes, and retry the commit.',
  ]);
}

const pyStaged = staged.some((stagedPath) => {
  const normalized = stagedPath.replaceAll('\\', '/');
  return normalized.endsWith('.py') && PY_SCOPES.some((scope) => normalized.startsWith(`${scope}/`));
});

if (pyStaged) {
  console.log('[pre-commit] Staged Python changes under docling_service/ or tests/python/; running Ruff ...');
  let command;
  let prefixArgs = [];
  if (toolStatus('ruff', ['--version']) === 0) {
    command = 'ruff';
    console.log('[pre-commit] Using local `ruff`.');
  } else if (toolStatus('uvx', ['--version']) === 0) {
    command = 'uvx';
    prefixArgs = [UVX_RUFF_SPEC];
    console.log(`[pre-commit] Local \`ruff\` not found; using \`uvx ${UVX_RUFF_SPEC}\`.`);
  } else {
    fail([
      'Neither `ruff` nor `uvx` is available on PATH — Python checks cannot run; commit blocked.',
      'Install ruff locally, or install uv (https://docs.astral.sh/uv/) so the pinned `uvx ruff==0.17.6` fallback works.',
    ]);
  }
  for (const [args, label] of [
    [['check', ...PY_SCOPES], 'ruff check'],
    [['format', '--check', ...PY_SCOPES], 'ruff format --check'],
  ]) {
    const res = spawnSync(command, [...prefixArgs, ...args], {
      cwd: repoRoot,
      stdio: 'inherit',
      shell: USE_SHELL,
    });
    if (res.error) fail([`failed to execute \`${command}\`: ${res.error.message}`]);
    if (res.status !== 0) {
      fail([
        `\`${label} ${PY_SCOPES.join(' ')}\` failed — commit blocked. Fix the reported issues, re-stage, and retry.`,
      ]);
    }
  }
}

console.log('[pre-commit] All checks passed.');

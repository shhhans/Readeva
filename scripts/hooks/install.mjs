// Activates the Readeva pre-commit hook by pointing `core.hooksPath` at the
// versioned .githooks/ directory. Runs automatically via the `prepare` lifecycle
// (npm install / npm ci) and can be re-run manually with `npm run prepare`.
// Design notes:
// - `core.hooksPath .githooks` is a RELATIVE path: git resolves it against the root
//   of the working tree where each command runs, so every worktree/clone of this
//   repository uses its own checked-out .githooks/ (version-controlled, no copies
//   to go stale). Branches that predate .githooks/ (e.g. other worktrees) resolve
//   to a missing directory and simply run no hooks, matching their prior behavior.
// - A relative hooksPath also avoids writing absolute paths into the shared git
//   config, keeping clones portable across machines and worktrees.
// - An existing core.hooksPath pointing elsewhere is respected, never overridden.
// - Safe without .git (exported trees, artifact installs): skips with a log so
//   `npm install` / `npm ci` still succeed.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HOOKS_PATH = '.githooks';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function skip(message) {
  console.log(`[install-hooks] ${message}`);
  process.exit(0);
}

if (!existsSync(path.join(packageRoot, '.git'))) {
  skip(`No \`.git\` at ${packageRoot} — skipping pre-commit hook activation (npm install/ci unaffected).`);
}
if (!existsSync(path.join(packageRoot, HOOKS_PATH, 'pre-commit'))) {
  skip(`${HOOKS_PATH}/pre-commit is missing in the working tree — nothing to activate.`);
}

function git(args) {
  return spawnSync('git', args, { cwd: packageRoot, encoding: 'utf8' });
}

const current = git(['config', '--local', '--get', 'core.hooksPath']);
if (current.error || current.status > 1) {
  skip(`git config failed — pre-commit hook not activated. ${(current.stderr ?? '').trim()}`);
}
if (current.status === 0) {
  const existing = current.stdout.trim();
  if (existing === HOOKS_PATH) {
    skip(`core.hooksPath already points to ${HOOKS_PATH} — nothing to do.`);
  }
  skip(
    `Existing core.hooksPath "${existing}" found — leaving it untouched; point it at ${HOOKS_PATH} manually if intended.`,
  );
}

const set = git(['config', '--local', 'core.hooksPath', HOOKS_PATH]);
if (set.error || set.status !== 0) {
  skip(`git config write failed — pre-commit hook not activated. ${(set.stderr ?? '').trim()}`);
}
console.log(
  `[install-hooks] Activated pre-commit hook: core.hooksPath -> ${HOOKS_PATH} (per working tree, versioned).`,
);

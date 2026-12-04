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
// - An existing core.hooksPath at ANY scope (system/global/local/worktree) is
//   respected, never overridden: prepare only writes the repository-local value
//   when no scope configures it, so a user's own global/system hook setup is
//   never shadowed (local config would take precedence over it).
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

// Probe every config scope (system/global/local/worktree): local would shadow a
// user's global/system core.hooksPath, so the local value must only be written
// when no scope already configures it.
const probe = git(['config', '--show-scope', '--get-all', 'core.hooksPath']);
if (probe.error || probe.status > 1) {
  skip(`git config failed — pre-commit hook not activated. ${(probe.stderr ?? '').trim()}`);
}
if (probe.status === 0) {
  const entries = probe.stdout
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('\t'));
  const scopes = [...new Set(entries.map((entry) => entry.slice(0, entry.indexOf('\t'))))];
  const values = entries.map((entry) => entry.slice(entry.indexOf('\t') + 1));
  if (entries.length === 1 && scopes[0] === 'local' && values[0] === HOOKS_PATH) {
    skip(`core.hooksPath already points to ${HOOKS_PATH} (local) — nothing to do.`);
  }
  skip(
    `Existing core.hooksPath at ${scopes.join(', ')} scope (${values.join(', ')}) — leaving it untouched so the user's existing hooks are not shadowed; point it at ${HOOKS_PATH} manually if intended.`,
  );
}

const set = git(['config', '--local', 'core.hooksPath', HOOKS_PATH]);
if (set.error || set.status !== 0) {
  skip(`git config write failed — pre-commit hook not activated. ${(set.stderr ?? '').trim()}`);
}
console.log(
  `[install-hooks] Activated pre-commit hook: local core.hooksPath -> ${HOOKS_PATH} (no other scope configures core.hooksPath; per working tree, versioned).`,
);

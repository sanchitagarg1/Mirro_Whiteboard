// Points git at the committed hooks in .githooks/. Runs automatically on `npm install`
// through the "prepare" script. Outside a git work tree (for example inside a Docker
// build) there is nothing to install, so it exits quietly.

import { spawnSync } from 'node:child_process';

const check = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
if (check.error || check.status !== 0 || check.stdout.trim() !== 'true') {
  console.log('[hooks] not inside a git work tree; skipping hook install');
  process.exit(0);
}

const result = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'inherit' });
if (result.status === 0) console.log('[hooks] git hooks enabled from .githooks/ (pre-commit: gitleaks)');
process.exit(result.status ?? 1);

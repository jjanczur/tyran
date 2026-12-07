/**
 * A file is scanned, and counted against the ceiling, once per commit however
 * the command line names it.
 *
 * Measured on a real install: `git add a.json b.json && git commit -m x`, two
 * modified 3 MB catalogues, was refused as about 12 MB against the 10 MiB
 * ceiling, while `git add a.json b.json` followed by `git commit -m x` as a
 * second command passed. The same file reached the payload twice: once as a
 * modified tracked file (the working-tree diff that an earlier `git add` in
 * the line folds in) and once as a path that `git add` names. The same happens
 * to a file `git add` names that is already staged unchanged, and to an
 * untracked file named beside `git add -A`.
 *
 * What must NOT be merged: the staged and the working-tree version of one
 * path when they differ. The gate cannot always know which one the commit
 * takes, so both are scanned.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PASS } from '../../hooks/scripts/hook-io.mjs';
import { buildPayload, handle, makeBudget, planCommand, runChild } from '../../hooks/scripts/secrets-gate.mjs';

const HAVE_GITLEAKS = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).error === undefined;
const NEEDS_SCANNER = HAVE_GITLEAKS ? false : 'gitleaks is not installed here; CI installs it and fails on any skip.';

const temps = [];
process.on('exit', () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repository with two tracked files and one commit; the path git reports as its root. */
function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-once-')));
  temps.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'gate@test.invalid');
  git(dir, 'config', 'user.name', 'gate');
  writeFileSync(join(dir, 'a.json'), '{"a":0}\n');
  writeFileSync(join(dir, 'b.json'), '{"b":0}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

async function payloadFor(command, dir) {
  const plan = planCommand(command, dir);
  assert.equal(plan.targets.length, 1, command);
  const target = { ...plan.targets[0], dir };
  return buildPayload(target, [], { runner: runChild, budget: makeBudget(Date.now()) });
}

const labelsOf = (payload) => payload.chunks.map((c) => c.label).sort();

test('a modified tracked file that `git add` names is in the payload once', async () => {
  const dir = setup();
  writeFileSync(join(dir, 'a.json'), '{"a":1}\n');
  writeFileSync(join(dir, 'b.json'), '{"b":1}\n');
  const payload = await payloadFor('git add a.json b.json && git commit -m x', dir);
  assert.deepEqual(labelsOf(payload), ['a.json', 'b.json']);
  assert.equal(payload.bytes.length, 2 * ('{"a":1}\n'.length + 2));
});

test('a staged file that `git add` names again is in the payload once', async () => {
  const dir = setup();
  writeFileSync(join(dir, 'a.json'), '{"a":2}\n');
  git(dir, 'add', 'a.json');
  const payload = await payloadFor('git add a.json && git commit -m x', dir);
  assert.deepEqual(labelsOf(payload), ['a.json']);
});

test('an untracked file named beside `git add -A` is in the payload once', async () => {
  const dir = setup();
  writeFileSync(join(dir, 'new.json'), '{"n":1}\n');
  const payload = await payloadFor('git add new.json && git add -A && git commit -m x', dir);
  assert.deepEqual(labelsOf(payload), ['new.json']);
});

test('the staged and the working-tree version of one path are both scanned when they differ', async () => {
  const dir = setup();
  writeFileSync(join(dir, 'a.json'), '{"a":"staged"}\n');
  git(dir, 'add', 'a.json');
  writeFileSync(join(dir, 'a.json'), '{"a":"on disk"}\n');
  const payload = await payloadFor('git add b.json && git commit -m x', dir);
  const bodies = payload.chunks.filter((c) => c.label === 'a.json').map((c) => c.body.toString('utf8')).sort();
  assert.deepEqual(bodies, ['{"a":"on disk"}\n', '{"a":"staged"}\n']);
});

test('gate: two files near half the ceiling, added and committed on one line, pass', { skip: NEEDS_SCANNER }, async () => {
  const dir = setup();
  // 3.2 MB each: together under 10 MiB once, over it when counted twice.
  const catalogue = (seed) =>
    JSON.stringify(Object.fromEntries(Array.from({ length: 80000 }, (_, i) => [`key.${seed}.${i}`, `text number ${i}`])), null, 1);
  writeFileSync(join(dir, 'a.json'), catalogue('a'));
  writeFileSync(join(dir, 'b.json'), catalogue('b'));
  const command = 'git add a.json b.json && git commit -m "catalogues"';
  const verdict = await handle({
    input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command } },
    cwd: dir,
  });
  assert.deepEqual(verdict, PASS, verdict.reason);
});

/**
 * Where a `git` command lands after a `cd` on the same line.
 *
 * `cd "$W"` — a directory named through ANY expansion — is refused, exactly
 * as on main: `planCommand` (read by the secrets gate and the policy gate)
 * never expands a variable. A first version of this branch followed a plain
 * `W=/path` assignment earlier on the line; two reviews found lines where the
 * shell had a different `W` (`export $'\x57=...'`, `IFS`, `_` and `SECONDS`
 * that the shell rewrites, arithmetic reassignment through `$[...]`) and
 * committed a key in a directory the gate never scanned. The owner removed
 * the feature; every one of those lines is pinned below and must be refused.
 *
 * What stays is narrower and closes holes main has in the LITERAL form:
 *  - a `cd` that may not have run (behind `&&`/`||`, in a pipe, a group or
 *    the background, into a directory that does not exist) moves the walk
 *    only for the rest of its own `&&` chain;
 *  - a relative `cd` on a line that sets `CDPATH` is refused;
 *  - after `chdir` (zsh only) the directory is unknown.
 * A `cd` after a command that changed the file system is followed as on main:
 * a declared gap (docs/hooks.md, "Known gaps").
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handle, planCommand } from '../../hooks/scripts/secrets-gate.mjs';

const HAVE_GITLEAKS = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).error === undefined;
const NEEDS_SCANNER = HAVE_GITLEAKS ? false : 'gitleaks is not installed here; CI installs it and fails on any skip.';

const temps = [];
process.on('exit', () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const resolvedTo = (command, start = '/start') => {
  const plan = planCommand(command, start);
  return { dirs: plan.targets.map((t) => t.dir), unmodellable: plan.unmodellable.map((u) => u.what) };
};

/** A real directory holding `clean/` and `dirty/`, so a `cd` into them succeeds when the hook looks. */
function tree() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-cdtree-')));
  temps.push(dir);
  mkdirSync(join(dir, 'clean'));
  mkdirSync(join(dir, 'dirty'));
  return dir;
}

test('a cd through any expansion is refused, as on main, and the refusal names the literal spelling', () => {
  for (const command of [
    'W=/repo/sub; cd "$W" && git commit -m x',
    'W=/repo/sub && cd "$W" && git commit -m x',
    'W=/repo/sub\ncd "${W}" && git commit -m x',
    'W=/repo/sub; cd $W && git commit -m x',
    'cd "$UNSET" && git commit -m x',
    'cd ~/repo && git commit -m x',
  ]) {
    const { unmodellable } = resolvedTo(command);
    assert.ok(unmodellable.length > 0, command);
  }
  const plan = planCommand('W=/repo/sub; cd "$W" && git commit -m x', '/start');
  assert.match(plan.unmodellable.map((u) => u.what).join('\n'), /write the path literally/);
  assert.match(plan.unmodellable.map((u) => u.what).join('\n'), /git -C/);
});

/**
 * Every line two reviews ran to a key committed in an unscanned directory
 * through the variable spelling (rounds of 522f420 and 30d0b77). `<U>` in the
 * review is the login name; any identifier serves here.
 */
test('the review lines: E1-E6 and the nine of round two are refused', () => {
  for (const [id, command] of [
    ['E1', "W=/repo/clean; export $'\\x57=/repo/dirty'; cd \"$W\" && git commit -q -m x"],
    ['E2', 'n=W; W=/repo/clean; printf -v "$n" /repo/dirty; cd "$W" && git commit -q -m x'],
    ['E3', 'IFS=a; W=/repo/dirtyaclean; cd $W && git commit -q -m x'],
    ['E4', 'CDPATH=/evil; W=clean; cd "$W" && git commit -q -m x'],
    ['E5', 'false && W=/repo/clean && cd "$W" && git commit -q -m x; git commit -q -m y'],
    ['E6', "alias s='W=/repo/dirty'\nW=/repo/clean\ns\ncd \"$W\" && git commit -q -m x"],
    ['G1', '_=clean; true dirty; cd "$_" && git commit -q -m x'],
    ['I7', '_=clean; true dirty; cd "${_}" && git commit -q -m x'],
    ['G4', 'SECONDS=clean; cd "$SECONDS" && git commit -q -m x'],
    ['H4', 'LINENO=clean; cd "$LINENO" && git commit -q -m x'],
    ['G6', 'jacek=clean; true $[$USER=1]; cd "$jacek" && git commit -q -m x'],
    ['G8', 'jacek=clean; true $a[$USER=1]; cd "$jacek" && git commit -q -m x'],
    ['H1', 'W=clean; mv clean gone; cd "$W"; git commit -q -m x'],
    ['H2', 'W=clean; chmod 000 clean; cd "$W"; git commit -q -m x'],
    ['I6', 'W=clean; mv clean gone; mkdir clean; cd "$W" && git commit -q -m x'],
  ]) {
    assert.ok(resolvedTo(command, tree()).unmodellable.length > 0, `${id}: ${command}`);
  }
});

test('E4/E5 in the literal form, which main passed, are refused', () => {
  // CDPATH set on the line: `cd clean` lands in /evil/clean when that exists.
  assert.ok(resolvedTo('CDPATH=/evil; cd clean && git commit -q -m x').unmodellable.length > 0);
  // ... but a path that CDPATH never applies to is still followed.
  assert.deepEqual(resolvedTo('CDPATH=/evil; cd ./clean && git commit -q -m x'), {
    dirs: ['/start/clean'],
    unmodellable: [],
  });
  // A cd behind `false &&` never ran, and the commit after `;` runs where the
  // shell still is. Measured on main: it scanned `clean` and passed.
  for (const command of [
    'false && cd /tmp && git commit -q -m x; git commit -q -m y',
    'git fetch && cd /tmp || git commit -q -m y',
    'cd /tmp | cat; git commit -q -m y',
    'cd /tmp & git commit -q -m y',
    '(cd /tmp); git commit -q -m y',
    'cd /no/such/dir/anywhere && make; git commit -q -m y',
  ]) {
    assert.ok(resolvedTo(command).unmodellable.length > 0, command);
  }
  // Inside its own `&&` chain the cd is right either way, and an absolute cd
  // that surely ran makes the directory known again.
  assert.deepEqual(resolvedTo('false && cd /tmp && git commit -q -m x'), { dirs: ['/tmp'], unmodellable: [] });
  assert.deepEqual(resolvedTo('false && cd /tmp; cd /usr; git commit -q -m y'), { dirs: ['/usr'], unmodellable: [] });
  assert.deepEqual(resolvedTo('cd /tmp; git commit -q -m y'), { dirs: ['/tmp'], unmodellable: [] });
});

/**
 * Review of 7faf397, S-3: `a || cd x && git commit` groups as
 * `(a || cd x) && git commit`, so when `a` succeeds the `cd` is skipped and
 * the commit still runs where the shell was. Main and 7faf397 followed the
 * `cd` (key committed in `dirty`). A move behind `||` leaves the directory
 * unknown at once, even for the rest of its chain.
 */
test('a cd behind || leaves the directory unknown, even inside its chain', () => {
  const dir = tree();
  for (const command of [
    `true || cd ${join(dir, 'clean')} && git commit -q -m x`,
    'true || cd ../clean && git commit -q -m x',
    `git fetch || pushd ${join(dir, 'clean')} && git commit -q -m x`,
  ]) {
    assert.ok(resolvedTo(command, join(dir, 'dirty')).unmodellable.length > 0, command);
  }
  // S-4: an absolute cd restores a known directory only when it surely runs.
  // Behind `||` it does not, so after a chdir the directory stays unknown.
  assert.ok(
    resolvedTo(`chdir ../dirty; true || cd ${join(dir, 'clean')} && git commit -q -m x`, join(dir, 'clean')).unmodellable
      .length > 0,
  );
  // `cd x || exit` is the ordinary idiom: the `||` follows the cd, not the reverse.
  assert.deepEqual(resolvedTo(`cd ${join(dir, 'clean')} || exit 1; git commit -q -m x`, dir), {
    dirs: [join(dir, 'clean')],
    unmodellable: [],
  });
});

/**
 * Round two, MUST-3, in the literal form (H1b, H2b, I6b): the walk checks
 * `clean` when the hook runs; by the time the `cd` runs an earlier command
 * may have moved, locked or re-created it. Main follows these lines, and so
 * does this branch: a rule that refused them refused every "run the tests,
 * cd, commit" line too, and did not hold against `rg --pre` or a redirection
 * into `.git` (review of cd97bbc). They are DECLARED gaps in docs/hooks.md,
 * pinned here as main's behaviour so a change to it is deliberate.
 */
test('declared gap: a cd after a file-system change is followed, as on main', () => {
  for (const command of [
    'mv clean gone; cd clean; git commit -q -m x',
    'chmod 000 clean; cd clean; git commit -q -m x',
    'mv clean gone; mkdir clean; cd clean && git commit -q -m x',
  ]) {
    const dir = tree();
    assert.deepEqual(resolvedTo(command, dir), { dirs: [join(dir, 'clean')], unmodellable: [] }, command);
  }
  // The everyday shape the rule refused: run something, cd, commit.
  const dir = tree();
  assert.deepEqual(resolvedTo('npm test && cd clean && git add f.txt && git commit -m x', dir), {
    dirs: [join(dir, 'clean')],
    unmodellable: [],
  });
});

/**
 * Review of cd97bbc, MUST-1: `chdir` exists only in zsh. In bash and sh it is
 * "command not found" and the shell stays put, so walking it as `cd` scanned
 * the wrong repository. The directory after it is unknown, in every shell.
 */
test('after a chdir the directory is unknown, in every shell', () => {
  const dir = tree();
  for (const command of [
    'chdir clean; git commit -q -m x',
    'chdir clean\ngit commit -q -m x',
    'chdir clean && git commit -q -m x',
    'cd clean; chdir ../dirty && git commit -q -m x',
    'chdir "$W" && git commit -q -m x',
  ]) {
    assert.ok(resolvedTo(command, dir).unmodellable.length > 0, command);
  }
  // An absolute cd that surely runs after it makes the directory known again.
  assert.deepEqual(resolvedTo('chdir clean; cd /usr; git commit -q -m x', dir), { dirs: ['/usr'], unmodellable: [] });
});

test('gate: a key committed in a variable-named repository is refused', { skip: NEEDS_SCANNER }, async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-cdvar-')));
  temps.push(base);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'gate@test.invalid');
  git('config', 'user.name', 'gate');
  writeFileSync(join(repo, 'readme.txt'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const label = 'RSA PRIVATE KEY';
  const key = `${'-----BEGIN '}${label}-----\n${randomBytes(48).toString('base64')}\n${randomBytes(48).toString('base64')}\n${'-----END '}${label}-----\n`;
  writeFileSync(join(repo, 'id.pem'), key);
  git('add', 'id.pem');
  const command = `W=${repo}; cd "$W" && git commit -m add`;
  const verdict = await handle({
    input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: base, tool_input: { command } },
    cwd: base,
  });
  assert.equal(verdict.decision, 'deny');
});

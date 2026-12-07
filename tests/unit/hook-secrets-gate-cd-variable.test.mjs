/**
 * `W=/path; cd "$W" && git commit ...` — a directory named through a variable
 * assigned earlier on the same line.
 *
 * `planCommand` (read by both the secrets gate and the policy gate) refused
 * every `cd` whose argument needed expansion, so a line that set the variable
 * two words earlier was refused as if the directory were unknowable. It is
 * not: a plain literal assignment, made unconditionally in this shell, is as
 * readable as the path itself. It is followed only when ALL of these hold,
 * and every other spelling keeps the refusal, now naming `git -C`:
 *
 *  - the assignment is a statement of its own (`W=/x cmd` sets W for `cmd`
 *    only, and `$W` on that line is expanded before it);
 *  - the value is literal: no `$`, quote-internal expansion, `~`, whitespace;
 *  - nothing between it and the use runs it conditionally or in a subshell
 *    (`false && W=/x; cd $W`, `(W=/x); cd $W`, `W=/x | cat; cd $W`);
 *  - the name is not assigned, read, unset or looped over again before the use;
 *  - the use is `cd`/`pushd` with exactly `"$W"` or `"${W}"`.
 *
 * Narrowed after review of 522f420 (see `substituteLiteralVariables`): one
 * assignment on the line, no builtin that can change a variable or `cd`, no
 * `IFS`, `CDPATH`, `$'...'`, pipe, `||`, group or subshell, and a `cd` that
 * surely runs.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handle, planCommand, substituteLiteralVariables } from '../../hooks/scripts/secrets-gate.mjs';

const HAVE_GITLEAKS = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).error === undefined;
const NEEDS_SCANNER = HAVE_GITLEAKS ? false : 'gitleaks is not installed here; CI installs it and fails on any skip.';

const resolvedTo = (command, start = '/start') => {
  const plan = planCommand(command, start);
  return { dirs: plan.targets.map((t) => t.dir), unmodellable: plan.unmodellable.map((u) => u.what) };
};

test('a literal assignment earlier on the line resolves the `cd` that uses it', () => {
  for (const command of [
    'W=/repo/sub; cd "$W" && git commit -m x',
    'W=/repo/sub && cd "$W" && git commit -m x',
    'W=/repo/sub\ncd "${W}" && git commit -m x',
    "W='/repo/sub'; cd \"${W}\" && git commit -m x",
    'W=/repo/sub; cd "$W" && git commit -m x 2>&1',
  ]) {
    assert.deepEqual(resolvedTo(command), { dirs: ['/repo/sub'], unmodellable: [] }, command);
  }
});

/**
 * Review of 522f420: six lines where the first version followed the variable
 * and a real shell then committed in ANOTHER directory (E1, E3 measured
 * COMMITTED in `dirty`), or where nothing on the line proved the `cd` ran.
 * Each now behaves exactly as main: the `cd` is not followed, and a commit
 * that depends on it is refused.
 */
test('E1-E6: a line that can change the variable, or skip the cd, is not followed', () => {
  for (const [id, command] of [
    ['E1', "W=/repo/clean; export $'\\x57=/repo/dirty'; cd \"$W\" && git commit -q -m x"],
    ['E2', 'n=W; W=/repo/clean; printf -v "$n" /repo/dirty; cd "$W" && git commit -q -m x'],
    ['E3', 'IFS=a; W=/repo/dirtyaclean; cd $W && git commit -q -m x'],
    ['E4', 'CDPATH=/evil; W=clean; cd "$W" && git commit -q -m x'],
    ['E5', 'false && W=/repo/clean && cd "$W" && git commit -q -m x; git commit -q -m y'],
    ['E6', "alias s='W=/repo/dirty'\nW=/repo/clean\ns\ncd \"$W\" && git commit -q -m x"],
  ]) {
    assert.ok(resolvedTo(command).unmodellable.length > 0, `${id}: ${command}`);
  }
  // Each of the line-wide conditions on its own, with nothing else to catch the line.
  for (const command of [
    "W=/repo/sub; echo $'x'; cd \"$W\" && git commit -m x", // `$'...'` anywhere
    'IFS=a true; W=/repo/sub; cd "$W" && git commit -m x', // IFS, even as a prefix
    // zsh accepts a brace body without `;`, and `f` can reassign W in this
    // shell without the line ever naming W (N=W in the environment).
    'W=/repo/sub; f() { typeset -g "$N=/repo/x" }; f; cd "$W" && git commit -m x',
    // a program spelled through an expansion may be `read W`
    'W=/repo/sub; $CMD; cd "$W" && git commit -m x',
    // POSIX sh keeps a prefix assignment made in front of a special builtin
    'W=/repo/sub; W=/repo/dirty :; cd "$W" && git commit -m x',
  ]) {
    assert.equal(substituteLiteralVariables(command), command, command);
    assert.ok(resolvedTo(command).unmodellable.length > 0, command);
  }
});

test('E4/E5 in the literal form, which main passed too, are refused the same way', () => {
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

test('every spelling outside the narrow rule is still refused, and the refusal names git -C', () => {
  for (const command of [
    'W=/repo/sub cd "$W" && git commit -m x', // prefix form: W is set for cd only
    // Review of 522f420: only the narrow form is followed.
    'W=/repo/sub && cd $W && git commit -m x', // unquoted: IFS splits it, a glob expands it
    "W='/repo/sub'; cd ${W} && git commit -m x",
    'export W=/repo/sub; cd "$W" && git commit -m x', // export: not a plain assignment
    'A=/repo; W=/repo/sub; cd "$W" && git commit -m x', // two assignments on the line
    'W=sub; cd /repo && cd "$W" && git commit -m x', // the cd runs only if the first one did
    'W=/repo/sub; git fetch && cd "$W" && git commit -m x', // likewise
    'W=/repo/sub; echo $W; cd "$W" && git commit -m x', // an unquoted mention elsewhere
    'W=/repo/sub; declare -n R=W; R=/x; cd "$W" && git commit -m x',
    'W=/repo/sub; time read W; cd "$W" && git commit -m x',
    'W=/repo/sub; $X W; cd "$W" && git commit -m x', // a program spelled through a variable
    'W=/repo/sub; shopt -s cdable_vars; cd "$W" && git commit -m x',
    'false && W=/repo/sub; cd "$W" && git commit -m x', // conditional, then a new statement
    '(W=/repo/sub); cd "$W" && git commit -m x', // subshell
    'W=/repo/sub | cat; cd "$W" && git commit -m x', // pipeline member
    'W=/repo/sub; unset W; cd "$W" && git commit -m x',
    'W=/repo/sub; read W; cd "$W" && git commit -m x',
    'W=/repo/sub; for W in a b; do :; done; cd "$W" && git commit -m x',
    'W=/repo/sub; W=$(pwd); cd "$W" && git commit -m x',
    'W="$HOME/x"; cd "$W" && git commit -m x', // value needs expansion
    'W=~/x; cd "$W" && git commit -m x', // tilde
    'W="/repo/sub;x"; cd "$W" && git commit -m x', // a separator inside the value
    "W='/a b'; cd $W && git commit -m x", // whitespace: word-split when unquoted
    "W=/repo/sub; cd '$W' && git commit -m x", // single quotes: a literal $W
    'W=/repo/sub; cd "$W/x" && git commit -m x', // not exactly the variable
    'git commit -m "a; W=/tmp/evil; b"; cd "$W" && git push origin main', // assignment inside a quote
    'cd "$UNSET" && git commit -m x',
    // The assignment's OWN leading separator decides whether it ran.
    'true || W=/repo/sub; cd "$W" && git commit -m x',
    'x | W=/repo/sub; cd "$W" && git commit -m x',
    'echo hi > W=/repo/sub; cd "$W" && git commit -m x',
    'case y in y) W=/repo/sub ;; esac; cd "$W" && git commit -m x',
    // A compound command's body runs conditionally, even on a line of its own.
    'if false; then\nW=/repo/sub\nfi\ncd "$W" && git commit -m x',
    'while false; do\nW=/repo/sub\ndone\ncd "$W" && git commit -m x',
    'f() {\nW=/repo/sub\n}\ncd "$W" && git commit -m x',
    // A comment is not code: only the first assignment runs.
    'W=/safe # ; W=/repo/sub\ncd "$W" && git commit -m x',
  ]) {
    const { unmodellable } = resolvedTo(command);
    assert.ok(unmodellable.length > 0, command);
  }
  const plan = planCommand('cd "$W" && git commit -m x', '/start');
  assert.match(plan.unmodellable.map((u) => u.what).join('\n'), /git -C/);
});

test('the substitution touches only the cd argument, never the text that is scanned', () => {
  assert.equal(substituteLiteralVariables('W=/r; cd "$W" && git commit -m "$W"'), 'W=/r; cd /r && git commit -m "$W"');
  // A line it does not model is returned unchanged.
  const heredoc = 'W=/r; cd "$W" && git commit -F - <<EOF\nmsg\nEOF';
  assert.equal(substituteLiteralVariables(heredoc), heredoc);
});

test('gate: a key committed in the variable-named repository is still refused', { skip: NEEDS_SCANNER }, async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-cdvar-')));
  try {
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
    assert.match(verdict.reason, /secret-shaped finding/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

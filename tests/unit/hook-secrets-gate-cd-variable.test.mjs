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
 *  - after `chdir` (zsh only) the directory is unknown;
 *  - a move the walk cannot place in time (behind `!`, `time`, a keyword or
 *    a wrapper such as `env`; inside an `if`, a loop, a `case`, a `{ }`
 *    group or a quoted value; after a function definition or an alias)
 *    leaves the directory unknown for the rest of the line.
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

/**
 * Review of 65eae5b, S-5: the walk saw a `cd` only as the first word of its
 * statement. Behind `!`, a keyword or zsh's `noglob`/`nocorrect` it was not
 * seen at all, and these six forms, run from `clean`, committed the key in
 * `dirty` on main and on 65eae5b alike.
 */
test('S-5: a cd behind ! or a keyword leaves the directory unknown for the rest of the line', () => {
  const dir = tree();
  const from = join(dir, 'clean');
  for (const command of [
    '! cd ../dirty || git commit -q -m x',
    '! cd ../dirty; git commit -q -m x',
    '! pushd ../dirty >/dev/null; git commit -q -m x',
    'if cd ../dirty; then git commit -q -m x; fi',
    'if true; then cd ../dirty; fi; git commit -q -m x',
    // Keywords are not skipped: this `cd` never ran.
    'if false; then cd ../dirty; fi; git commit -q -m x',
    'while cd ../dirty; do git commit -q -m x; break; done',
    'time cd ../dirty; git commit -q -m x',
    'time cd ../dirty && git commit -q -m x',
    '! chdir ../dirty; git commit -q -m x',
    // The program after a keyword is read as one: `eval` here is refused as anywhere.
    'if true; then eval "$MOVE"; fi; git commit -q -m x',
  ]) {
    assert.ok(resolvedTo(command, from).unmodellable.length > 0, command);
  }
  // `time` is still transparent for the git command behind it.
  assert.deepEqual(resolvedTo('time git commit -q -m x', from), { dirs: [from], unmodellable: [] });
  // A git command behind a keyword is planned where it stands, a `cd` in its
  // message is text, and one in the same statement before it is not skipped.
  for (const command of [
    'if true; then git commit -q -m "cd fix"; fi',
    'time git commit -q -m "fix cd"',
    '! git commit -q -m "pushd"',
    'for i in 1; do git commit -q -m "cd"; done',
  ]) {
    assert.deepEqual(resolvedTo(command, from), { dirs: [from], unmodellable: [] }, command);
  }
  assert.ok(resolvedTo('if [[ -d cd ]] git commit -q -m x', from).unmodellable.length > 0);
});

/**
 * zsh runs the `cd` behind `noglob`/`nocorrect`; bash and sh fail with
 * "command not found" and stay. Following it (zsh's reading) committed a key
 * in bash and sh from `dirty` where main refused: the directory after them is
 * unknown in every shell, as after `chdir`.
 */
test('S-5: a cd behind noglob or nocorrect leaves the directory unknown, in every shell', () => {
  const dir = tree();
  for (const [from, command] of [
    ['clean', 'noglob cd ../dirty; git commit -q -m x'],
    ['clean', 'nocorrect cd ../dirty && git commit -q -m x'],
    // P3/P3b/P3s and P4b of the round-5 table: zsh lands in clean, bash and sh stay in dirty.
    ['dirty', 'noglob cd ../clean; git commit -q -m x'],
    ['dirty', 'nocorrect cd ../clean && git commit -q -m x'],
    // No later cd makes it known again.
    ['dirty', `noglob cd ../clean; cd ${join(dir, 'clean')}; git commit -q -m x`],
  ]) {
    assert.ok(resolvedTo(command, join(dir, from)).unmodellable.length > 0, command);
  }
  // A git command behind them is still found and planned.
  assert.deepEqual(resolvedTo('noglob git commit -q -m x', join(dir, 'clean')), {
    dirs: [join(dir, 'clean')],
    unmodellable: [],
  });
  // The plain forms into the clean repository still pass.
  for (const command of [
    'cd ../clean && git commit -q -m x',
    'cd ../clean || exit 1; git commit -q -m x',
    'command cd ../clean; git commit -q -m x',
    'builtin cd ../clean; git commit -q -m x',
  ]) {
    assert.deepEqual(resolvedTo(command, join(dir, 'dirty')), { dirs: [join(dir, 'clean')], unmodellable: [] }, command);
  }
});

test('S-5: a prefix that runs a program runs an external cd, which cannot move the shell', () => {
  const dir = tree();
  for (const command of [
    'env cd ../clean; git commit -q -m x',
    'nice cd ../clean; git commit -q -m x',
    'nohup cd ../clean; git commit -q -m x',
    // An option on the prefix: `command -p cd` moves bash and not zsh, `-v` neither.
    'command -p cd ../clean; git commit -q -m x',
    'command -v cd ../clean; git commit -q -m x',
  ]) {
    assert.ok(resolvedTo(command, join(dir, 'dirty')).unmodellable.length > 0, command);
  }
});

test('S-5: cd with two directories is zsh path substitution, and bash does something else', () => {
  const dir = tree();
  // zsh replaces `clean` with `dirty` in $PWD; bash 3.2 goes to `clean`.
  assert.ok(resolvedTo('cd clean dirty && git commit -q -m x', dir).unmodellable.length > 0);
  // One directory, quoted, after an option and before a redirection, is still one.
  assert.deepEqual(resolvedTo('cd -P "clean" >/dev/null && git commit -q -m x', dir), {
    dirs: [join(dir, 'clean')],
    unmodellable: [],
  });
});

test('S-5: a cd anywhere inside an if, a case or a { } group leaves the directory unknown', () => {
  const dir = tree();
  for (const command of [
    'if false; then echo; cd ../clean; fi; git commit -q -m x',
    'if true; then echo; else cd ../clean; fi; git commit -q -m x',
    'case x in x) cd ../clean;; esac; git commit -q -m x',
    'false && { echo; cd ../clean; }; git commit -q -m x',
  ]) {
    assert.ok(resolvedTo(command, join(dir, 'dirty')).unmodellable.length > 0, command);
  }
  // Once the block is closed, a cd after it is followed as usual.
  for (const command of [
    'if true; then echo; fi; cd ../clean && git commit -q -m x',
    '{ echo; }; cd ../clean && git commit -q -m x',
    'echo ${HOME}; git rev-parse stash@{0}; cd ../clean && git commit -q -m x',
  ]) {
    const { dirs, unmodellable } = resolvedTo(command, join(dir, 'dirty'));
    assert.deepEqual({ last: dirs.at(-1), unmodellable }, { last: join(dir, 'clean'), unmodellable: [] }, command);
  }
});

test('S-5: a function body or a loop runs its git commands after its cd, so neither is followed', () => {
  const dir = tree();
  const from = join(dir, 'clean');
  for (const command of [
    // A later absolute cd does not restore the directory: `f` moves again.
    `f() { cd ../dirty; }; cd ${from}; f; git commit -q -m x`,
    `f() cd ../dirty; cd ${from}; f; git commit -q -m x`,
    'f() { git commit -q -m x; }; cd ../dirty; f',
    'function f { git commit -q -m x; }; cd ../dirty; f',
    // An alias renames the move (bash expands it on the next line).
    'shopt -s expand_aliases\nalias c=cd\nc ../dirty\ngit commit -q -m x',
    // A DEBUG trap runs its text before every later command.
    'trap cd\\ ../dirty DEBUG; git commit -q -m x',
    // The second pass commits in dirty, though the commit is written first.
    'for i in 1 2; do git commit -q -m x; cd ../dirty; done',
    'while true; do git commit -q -m x && cd ../dirty || break; done',
    // A `done` inside a quoted message does not end the loop.
    'for i in 1 2; do git commit -q -m "a\ndone"; cd ../dirty; done',
  ]) {
    assert.ok(resolvedTo(command, from).unmodellable.length > 0, command);
  }
  // A loop that does not move is read as before, and so is a cd after it.
  assert.deepEqual(resolvedTo('for f in a b; do git add "$f"; done; git commit -q -m x', from), {
    dirs: [from],
    unmodellable: [],
  });
  assert.deepEqual(resolvedTo('for f in a b; do echo "$f"; done; cd ../dirty && git commit -q -m x', from), {
    dirs: [join(dir, 'dirty')],
    unmodellable: [],
  });
});

test('S-5: a cd inside a subshell or a substitution lasts only to its end', () => {
  const dir = tree();
  const from = join(dir, 'dirty');
  for (const command of [
    '(true; cd ../clean); git commit -q -m x',
    'X=`true; cd ../clean`; git commit -q -m x',
    'X="$(true; cd ../clean)"; git commit -q -m x',
    // A case pattern's `)` does not close the subshell around it.
    '(case x in x) true;; esac; cd ../clean); git commit -q -m x',
  ]) {
    assert.ok(resolvedTo(command, from).unmodellable.length > 0, command);
  }
  assert.deepEqual(resolvedTo('(true; cd ../clean && git commit -q -m x)', from), {
    dirs: [join(dir, 'clean')],
    unmodellable: [],
  });
  // After esac the subshell's own `)` closes it again, and a cd after it is followed.
  const { dirs, unmodellable } = resolvedTo('(case x in x) true;; esac); true; cd ../clean; git commit -q -m x', from);
  assert.deepEqual({ last: dirs.at(-1), unmodellable }, { last: join(dir, 'clean'), unmodellable: [] });
});

test('S-5: a shell started on the line runs its own cd', () => {
  const dir = tree();
  for (const [from, command] of [
    ['clean', "bash -c 'cd ../dirty && git commit -q -m x'"],
    ['clean', 'sh -c "cd ../dirty; git commit -q -m x"'],
    ['clean', "zsh -fc 'cd ../dirty; git commit -q -m x'"],
    ['dirty', 'bash <<EOF\ncd ../clean\nEOF\ngit commit -q -m x'],
  ]) {
    assert.ok(resolvedTo(command, join(dir, from)).unmodellable.length > 0, command);
  }
  // Without a move after it, or running a script, a shell changes nothing here.
  const from = join(dir, 'clean');
  assert.deepEqual(resolvedTo('bash <<EOF\ngit commit -q -m x\nEOF', from), { dirs: [from], unmodellable: [] });
  assert.deepEqual(resolvedTo('bash scripts/check.sh && cd ../dirty && git commit -q -m x', from), {
    dirs: [join(dir, 'dirty')],
    unmodellable: [],
  });
});

test('S-5: zsh short forms, time before a keyword, and pushd/popd options', () => {
  const dir = tree();
  for (const [from, command] of [
    ['clean', 'if [[ -d . ]] cd ../dirty; git commit -q -m x'],
    ['clean', 'repeat 1 cd ../dirty; git commit -q -m x'],
    ['dirty', 'time if false; then echo; cd ../clean; fi; git commit -q -m x'],
    ['clean', 'time for i in 1 2; do git commit -q -m x; cd ../dirty; done'],
    // `pushd -n` does not move bash; `popd +1` drops an entry without moving.
    ['dirty', 'pushd -n ../clean >/dev/null; git commit -q -m x'],
    ['dirty', `pushd ${join(dir, 'dirty')}; cd ../clean; popd +1; git commit -q -m x`],
  ]) {
    assert.ok(resolvedTo(command, join(dir, from)).unmodellable.length > 0, command);
  }
  // Neither an empty array nor a comment after the directory is a new rule.
  for (const command of ['files=(); cd ../clean && git commit -q -m x', 'cd ../clean # note\ngit commit -q -m x']) {
    const { dirs, unmodellable } = resolvedTo(command, join(dir, 'dirty'));
    assert.deepEqual({ last: dirs.at(-1), unmodellable }, { last: join(dir, 'clean'), unmodellable: [] }, command);
  }
});

test('S-5: keywords, braces and parentheses inside a quoted value are text', () => {
  const dir = tree();
  const from = join(dir, 'dirty');
  const clean = join(dir, 'clean');
  for (const command of [
    'git commit -q -m "Title\n\nif this works\nfor now"; cd ../clean; git commit -q -m y',
    'git commit -q -m "fix(gate): (a {"; cd ../clean; git commit -q -m y',
    // A backslash is plain text in single quotes, and escapes a quote in $'...'.
    "echo 'a\\'; echo 'if {'; cd ../clean; git commit -q -m y",
    "echo $'it\\'s { if'; cd ../clean; git commit -q -m y",
  ]) {
    const { dirs, unmodellable } = resolvedTo(command, from);
    assert.deepEqual({ last: dirs.at(-1), unmodellable }, { last: clean, unmodellable: [] }, command);
  }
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

test('gate: the S-5 forms are refused where a shell commits the key, and the plain forms into a clean repo pass', { skip: NEEDS_SCANNER }, async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-cdkw-')));
  temps.push(base);
  for (const name of ['clean', 'dirty']) {
    const repo = join(base, name);
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'gate@test.invalid');
    git('config', 'user.name', 'gate');
    if (name === 'clean') {
      writeFileSync(join(repo, 'readme.txt'), 'hello\n');
    } else {
      const label = 'RSA PRIVATE KEY';
      const body = `${randomBytes(48).toString('base64')}\n${randomBytes(48).toString('base64')}`;
      writeFileSync(join(repo, 'id.pem'), `${'-----BEGIN '}${label}-----\n${body}\n${'-----END '}${label}-----\n`);
    }
    git('add', '-A');
  }
  const verdictFrom = (name, command) => {
    const cwd = join(base, name);
    return handle({ input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } }, cwd });
  };
  // Main passed these lines from `clean`, and the shell committed the key in `dirty`.
  for (const command of [
    'if cd ../dirty; then git commit -q -m x; fi',
    '! cd ../dirty; git commit -q -m x',
    'noglob cd ../dirty; git commit -q -m x',
    'nocorrect cd ../dirty; git commit -q -m x',
  ]) {
    assert.equal((await verdictFrom('clean', command)).decision, 'deny', command);
  }
  for (const command of ['cd ../clean && git commit -q -m x', 'cd ../clean || exit 1; git commit -q -m x']) {
    const verdict = await verdictFrom('dirty', command);
    assert.notEqual(verdict.decision, 'deny', `${command}: ${JSON.stringify(verdict)}`);
  }
  // Refused as on main: bash and sh stay in `dirty` and commit the key there (P3b, P3s).
  for (const command of ['noglob cd ../clean; git commit -q -m x', 'nocorrect cd ../clean; git commit -q -m x']) {
    assert.equal((await verdictFrom('dirty', command)).decision, 'deny', command);
  }
  // A git command behind a keyword, with `cd` in its message, is still scanned.
  for (const command of ['if true; then git commit -q -m "cd fix"; fi', 'time git commit -q -m "fix cd"']) {
    const verdict = await verdictFrom('dirty', command);
    assert.equal(verdict.decision, 'deny', command);
    assert.match(JSON.stringify(verdict), /private-key/, command);
  }
});

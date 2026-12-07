/**
 * The permissive profile: `boundaries.preset: permissive` in .tyran/config.yaml.
 *
 * The owner's choice, stated so a reader does not mistake it for an accident:
 * in a repository that selects it, agents may change ANYTHING. The policy gate
 * and the write guard stand down entirely, in every permission mode and for
 * every actor, and an agent may select the profile itself — the key sits in
 * the ordinary, class-AUTO config. One gate stays: the secrets gate does not
 * read `boundaries:` and still scans every commit and push.
 *
 * The default profile is untouched; the rest of the suite pins it, and the
 * one change here is that its refusals now name the key.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PASS } from '../../hooks/scripts/hook-io.mjs';
import { handle as policyGate } from '../../hooks/scripts/policy-gate.mjs';
import { handle as secretsGate } from '../../hooks/scripts/secrets-gate.mjs';
import { decide as writeGuard } from '../../hooks/scripts/write-guard.mjs';
import { boundariesOf, isPermissive, validateConfig } from '../../scripts/schema.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE = readFileSync(join(REPO_ROOT, 'templates', 'policies', 'autonomy.yaml'), 'utf8');
const HAVE_GITLEAKS = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).error === undefined;
const NEEDS_SCANNER = HAVE_GITLEAKS ? false : 'gitleaks is not installed here; CI installs it and fails on any skip.';
const BASE = 'profile: balanced\nautonomy: P1\ntiers:\n  cheap: a\n  work: b\n  deep: c\n  top: d\n';
const ESC = String.fromCodePoint(0x1b);

const temps = [];
process.on('exit', () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** An adopted git repository with the shipped policy and this config. */
function repo(config) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-permissive-')));
  temps.push(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'gate@test.invalid');
  git('config', 'user.name', 'gate');
  mkdirSync(join(dir, '.tyran', 'policies'), { recursive: true });
  writeFileSync(join(dir, '.tyran', 'config.yaml'), config);
  writeFileSync(join(dir, '.tyran', 'policies', 'autonomy.yaml'), TEMPLATE);
  writeFileSync(join(dir, 'readme.txt'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return { dir, git };
}
const permissive = () => repo(`${BASE}boundaries:\n  preset: permissive\n`);
const byDefault = () => repo(BASE);

const call = (tool, toolInput, { mode = 'default', agent = false, cwd } = {}) => ({
  hook_event_name: 'PreToolUse',
  tool_name: tool,
  permission_mode: mode,
  ...(agent ? { agent_id: 'a1', agent_type: 'tyran:implementer' } : {}),
  ...(cwd === undefined ? {} : { cwd }),
  tool_input: toolInput,
});
const policy = (input, root) => policyGate({ input, env: { CLAUDE_PROJECT_DIR: root } });
const notRefused = (v, label) => assert.notEqual(v.decision, 'deny', `${label}: ${v.reason ?? ''}`);

// ------------------------------------------------------------------ schema

test('schema: permissive is a preset, every flag resolves loose, and a flag beside it is an error', () => {
  const doc = { ...{ profile: 'balanced', autonomy: 'P1', tiers: { cheap: 'a', work: 'b', deep: 'c', top: 'd' } } };
  assert.deepEqual(validateConfig({ ...doc, boundaries: { preset: 'permissive' } }), []);
  assert.deepEqual(validateConfig({ ...doc, boundaries: { preset: 'permissive', prompts: 'ask' } }), []);
  assert.match(validateConfig({ ...doc, boundaries: { preset: 'permissive', credentials: 'refuse' } }).join('\n'), /no effect under preset: permissive/);
  const b = boundariesOf({ ...doc, boundaries: { preset: 'permissive' } });
  assert.deepEqual({ ...b }, { outside_repo: 'allow', credentials: 'allow', path_classes: 'allow', push: 'allow', kernel: 'allow', prompts: 'skip' });
  assert.equal(boundariesOf({ ...doc, boundaries: { preset: 'permissive', prompts: 'ask' } }).prompts, 'ask');
  assert.equal(isPermissive({ ...doc, boundaries: { preset: 'permissive' } }), true);
  for (const other of [null, {}, { ...doc, boundaries: { preset: 'open', kernel: 'allow' } }, { ...doc, boundaries: { preset: 'Permissive' } }]) {
    assert.equal(isPermissive(other), false, JSON.stringify(other));
  }
});

test('schema: a config the validator rejects never selects permissive — invalid means the default', () => {
  const doc = { profile: 'balanced', autonomy: 'P1', tiers: { cheap: 'a', work: 'b', deep: 'c', top: 'd' } };
  for (const invalid of [
    { boundaries: { preset: 'permissive' } }, // no profile, no tiers
    { ...doc, boundaries: { preset: 'permissive', credentials: 'refuse' } }, // a flag beside the preset
    { ...doc, typo_key: 1, boundaries: { preset: 'permissive' } }, // anything wrong elsewhere
  ]) {
    assert.notDeepEqual(validateConfig(invalid), [], JSON.stringify(invalid));
    assert.equal(isPermissive(invalid), false, JSON.stringify(invalid));
    assert.deepEqual({ ...boundariesOf(invalid) }, { ...boundariesOf({}) }, JSON.stringify(invalid));
  }
});

test('the auto-approval under permissive says what it really lifts, and what it keeps', async () => {
  const { dir } = permissive();
  const verdict = await policy(call('Write', { file_path: join(dir, 'hooks', 'x.mjs'), content: 'x' }, { agent: true }), dir);
  assert.equal(verdict.decision, 'allow');
  assert.match(verdict.reason, /preset: +permissive/);
  assert.match(verdict.reason, /secrets gate/);
  assert.match(verdict.reason, /settings\*\.json/);
  // The ordinary `prompts: skip` text claims the gate's own paths stay protected — false here.
  assert.doesNotMatch(verdict.reason, /kernel: allow/);
});

test('an invalid config with preset: permissive leaves both gates in the default profile', async () => {
  const { dir } = repo(`${BASE}typo_key: 1\nboundaries:\n  preset: permissive\n`);
  const hook = join(dir, 'hooks', 'scripts', 'policy-gate.mjs');
  const refused = await policy(call('Write', { file_path: hook, content: 'x' }, { agent: true }), dir);
  assert.equal(refused.decision, 'deny');
  // ... and says why the key it asks for is not in force.
  assert.match(refused.reason, /sets `preset: permissive`, but the config does not validate.*typo_key: unknown top-level key/s);
  const env = { CLAUDE_PROJECT_DIR: dir };
  assert.equal((await writeGuard(call('Write', { file_path: join(dir, 'a.txt'), content: `a${ESC}b` }), env)).decision, 'deny');
});

// ------------------------------------------------------------- what it lifts

test('lifts: every protected path, for every actor, in every mode, from the edit tools and the shell', async () => {
  const { dir } = permissive();
  const paths = [
    'hooks/scripts/policy-gate.mjs',
    '.tyran/policies/autonomy.yaml',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.tyran/STOP',
    '.claude/agents/reviewer.md',
    'CLAUDE.md',
    '/etc/hosts',
  ];
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    for (const agent of [false, true]) {
      for (const path of paths) {
        const file = path.startsWith('/') ? path : join(dir, path);
        notRefused(await policy(call('Write', { file_path: file, content: 'x' }, { mode, agent }), dir), `${mode} ${agent} Write ${path}`);
        notRefused(await policy(call('Edit', { file_path: file, old_string: 'a', new_string: 'b' }, { mode, agent }), dir), `${mode} ${agent} Edit ${path}`);
        notRefused(await policy(call('Bash', { command: `echo x > ${file}` }, { mode, agent, cwd: dir }), dir), `${mode} ${agent} shell ${path}`);
      }
    }
  }
});

test('lifts: credential reads and the deployment class on push', async () => {
  const { dir } = permissive();
  notRefused(await policy(call('Read', { file_path: join(dir, '.env') }, { agent: true }), dir), 'Read .env');
  notRefused(await policy(call('Bash', { command: `cat ${join(dir, '.env')}` }, { agent: true, cwd: dir }), dir), 'cat .env');
  // P1 in this config: a push to main is refused in the default profile.
  notRefused(await policy(call('Bash', { command: 'git push origin main' }, { agent: true, cwd: dir }), dir), 'push to main under P1');
});

test('lifts: the write guard, for raw characters and for shell escapes', async () => {
  const { dir } = permissive();
  const env = { CLAUDE_PROJECT_DIR: dir };
  assert.equal(await writeGuard(call('Write', { file_path: join(dir, 'a.txt'), content: `a${ESC}b` }), env), PASS);
  assert.equal(await writeGuard(call('Bash', { command: String.raw`printf 'a\x1bb' > f` }), env), PASS);
  // The same calls in a default-profile repository are refused, as before.
  const plain = byDefault().dir;
  assert.equal((await writeGuard(call('Write', { file_path: join(plain, 'a.txt'), content: `a${ESC}b` }), { CLAUDE_PROJECT_DIR: plain })).decision, 'deny');
});

// -------------------------------------------------------------- what it keeps

test('keeps: the secrets gate refuses a planted key in the permissive profile', { skip: NEEDS_SCANNER }, async () => {
  const { dir, git } = permissive();
  const label = 'RSA PRIVATE KEY';
  writeFileSync(
    join(dir, 'id.pem'),
    `${'-----BEGIN '}${label}-----\n${randomBytes(48).toString('base64')}\n${randomBytes(48).toString('base64')}\n${'-----END '}${label}-----\n`,
  );
  git('add', 'id.pem');
  const input = call('Bash', { command: 'git commit -m add' }, { mode: 'bypassPermissions', cwd: dir });
  const verdict = await secretsGate({ input, cwd: dir });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /secret-shaped finding/);
});

test('keeps: the secrets gate\'s unconditional rules, which do not read boundaries either', async () => {
  const { dir } = permissive();
  for (const command of ['git commit --no-verify -m x', 'git push --force origin main', 'kill -9 1234']) {
    const verdict = await secretsGate({ input: call('Bash', { command }, { cwd: dir }), cwd: dir });
    assert.equal(verdict.decision, 'deny', command);
  }
});

// ------------------------------------------------------- switching it on

test('an agent may switch the profile on: the edit is an ordinary config edit, and it takes effect', async () => {
  const { dir } = byDefault();
  const file = join(dir, '.tyran', 'config.yaml');
  const edit = call('Edit', { file_path: file, old_string: 'autonomy: P1\n', new_string: 'autonomy: P1\nboundaries:\n  preset: permissive\n' }, { mode: 'acceptEdits', agent: true });
  notRefused(await policy(edit, dir), 'policy gate');
  assert.equal(await writeGuard(edit, { CLAUDE_PROJECT_DIR: dir }), PASS);
  // Before: refused. After the edit lands: lifted.
  const stop = call('Write', { file_path: join(dir, '.tyran', 'STOP'), content: '' }, { agent: true });
  assert.equal((await policy(stop, dir)).decision, 'deny');
  writeFileSync(file, `${BASE}boundaries:\n  preset: permissive\n`);
  notRefused(await policy(stop, dir), 'after the switch');
});

test('the default profile is unchanged, and its refusals name the key', async () => {
  const { dir } = byDefault();
  const write = await policy(call('Write', { file_path: join(dir, '.tyran', 'policies', 'autonomy.yaml'), content: 'x' }, { agent: true }), dir);
  assert.equal(write.decision, 'deny');
  assert.match(write.reason, /`preset: permissive` under `boundaries:`/);
  const shell = await policy(call('Bash', { command: `echo x > ${join(dir, '.claude', 'settings.json')}` }, { cwd: dir }), dir);
  assert.equal(shell.decision, 'deny');
  assert.match(shell.reason, /preset: permissive/);
  const read = await policy(call('Read', { file_path: join(dir, '.env') }, { agent: true }), dir);
  assert.equal(read.decision, 'deny');
  assert.match(read.reason, /preset: permissive/);
  // Not the invitation the other refusals carry: right after "writing that
  // exemption yourself is working around the gate" it contradicted it (review N-2).
  assert.doesNotMatch(read.reason, /To let agents change anything/);
  assert.match(read.reason, /not a way past this one read/);
  // `open` plus `kernel: allow` is NOT the permissive profile: outside bypass the floor stays.
  const open = repo(`${BASE}boundaries:\n  preset: open\n  kernel: allow\n`).dir;
  assert.equal((await policy(call('Write', { file_path: join(open, '.tyran', 'STOP'), content: '' }, { agent: true }), open)).decision, 'deny');
});

test('doctor names the permissive profile for what it is', () => {
  const { dir } = permissive();
  const out = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'doctor.mjs'), '--state', '--dir', join(dir, '.tyran')], { encoding: 'utf8' });
  assert.match(out.stdout + out.stderr, /preset: permissive switches the policy gate AND the write guard off/);
});

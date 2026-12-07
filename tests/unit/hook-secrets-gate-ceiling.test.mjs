/**
 * The secrets gate's size ceiling is configurable, bounded by what its
 * deadline can scan, and every way past it still REFUSES.
 *
 * `secrets.max_payload_mib` in `.tyran/config.yaml`, default 10, accepted
 * 1..20. 20 is the measured top: end to end through `handle()` on realistic
 * JSON/TS text, the slowest path (a path scan whose accounting fails and is
 * redone over stdin) took 5.8-6.6 s at 20 MiB and once 14.4 s at 24 MiB,
 * against ~13.8 s the gate may spend. The gate never fails open on size or
 * time: past the ceiling it refuses before reading, past the deadline it
 * refuses.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PASS } from '../../hooks/scripts/hook-io.mjs';
import {
  DEADLINE_MS,
  MAX_PAYLOAD_BYTES,
  ScanFailure,
  buildPayload,
  handle,
  makeBudget,
  payloadCeiling,
  planCommand,
  runChild,
} from '../../hooks/scripts/secrets-gate.mjs';
import { SECRETS_MAX_PAYLOAD_MIB, secretsSettings, validateConfig } from '../../scripts/schema.mjs';

const HAVE_GITLEAKS = spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).error === undefined;
const NEEDS_SCANNER = HAVE_GITLEAKS ? false : 'gitleaks is not installed here; CI installs it and fails on any skip.';

const MiB = 1024 * 1024;
const BASE_CONFIG = 'profile: balanced\nautonomy: P3\n';
const VALID = { profile: 'balanced', autonomy: 'P3', tiers: { cheap: 'a', work: 'b', deep: 'c', top: 'd' } };

const temps = [];
process.on('exit', () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Realistic text: a translation catalogue, newline-rich, `bytes` long. */
function catalogue(bytes, seed = 'a') {
  const lines = ['{'];
  let size = 2;
  for (let i = 0; size < bytes; i++) {
    const line = `  "screens.${seed}.label_${i}": "Translated text ${i}: the quick brown fox jumps over the lazy dog",`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join('\n').slice(0, bytes);
}

/** A repository with one commit and, optionally, a config. */
function repo(config = null) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tyran-ceiling-')));
  temps.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'gate@test.invalid');
  git(dir, 'config', 'user.name', 'gate');
  writeFileSync(join(dir, 'readme.txt'), 'hello\n');
  if (config !== null) {
    mkdirSync(join(dir, '.tyran'), { recursive: true });
    writeFileSync(join(dir, '.tyran', 'config.yaml'), config);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

const commitInput = (dir, command = 'git commit -m payload') => ({
  input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command } },
  cwd: dir,
});

// ------------------------------------------------------------------ schema

test('schema: absent or unreadable is the default; 1..20 is accepted, provenance included', () => {
  assert.equal(SECRETS_MAX_PAYLOAD_MIB, 20, 'pinned: the measured top, see docs/hooks.md');
  assert.deepEqual({ ...secretsSettings(null) }, { maxPayloadMib: 10, maxPayloadBytes: MAX_PAYLOAD_BYTES, fromConfig: false });
  assert.equal(secretsSettings({ secrets: { max_payload_mib: 16 } }).maxPayloadBytes, 16 * MiB);
  assert.equal(
    secretsSettings({ secrets: { max_payload_mib: { value: 20, source: 'measured', confidence: 1 } } }).maxPayloadMib,
    20,
  );
  for (const bad of [21, 64, 0, -1, 12.5, '16', null, true]) {
    const s = secretsSettings({ secrets: { max_payload_mib: bad } });
    assert.equal(s.maxPayloadBytes, MAX_PAYLOAD_BYTES, String(bad));
    assert.equal(s.fromConfig, false, String(bad));
  }
  const ok = (secrets) => validateConfig({ ...VALID, secrets });
  assert.deepEqual(ok({ max_payload_mib: 16 }), []);
  assert.deepEqual(ok({ max_payload_mib: { value: 16, source: 'measured', confidence: 1 } }), []);
  assert.match(validateConfig({ ...VALID, secrets: { max_payload_mib: 21 } }).join('\n'), /\[1, 20\]/);
  assert.match(validateConfig({ ...VALID, secrets: { max_mib: 16 } }).join('\n'), /secrets\.max_mib: unknown key/);
  assert.match(
    validateConfig({ ...VALID, secrets: { max_payload_mib: { value: 16 } } }).join('\n'),
    /source: required/,
  );
});

test('payloadCeiling reads the repository the command writes to, and degrades to the default', async () => {
  assert.equal((await payloadCeiling(repo())).bytes, MAX_PAYLOAD_BYTES);
  const raised = await payloadCeiling(repo(`${BASE_CONFIG}secrets:\n  max_payload_mib: 16\n`));
  assert.equal(raised.bytes, 16 * MiB);
  assert.match(raised.where, /16 MiB from `secrets\.max_payload_mib`/);
  // A block scalar is something this YAML subset rejects: the default, not a crash.
  assert.equal((await payloadCeiling(repo(`${BASE_CONFIG}secrets: >-\n  x\n`))).bytes, MAX_PAYLOAD_BYTES);
  assert.equal((await payloadCeiling(repo(`${BASE_CONFIG}secrets:\n  max_payload_mib: 99\n`))).bytes, MAX_PAYLOAD_BYTES);
  assert.equal((await payloadCeiling(repo(`${BASE_CONFIG}# ${'x'.repeat(70 * 1024)}\nsecrets:\n  max_payload_mib: 16\n`))).bytes, MAX_PAYLOAD_BYTES);
});

// ---------------------------------------------------------------- payload

test('buildPayload enforces the ceiling it is given, and the refusal names the knob', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'big.json'), catalogue(Math.round(1.5 * MiB)));
  git(dir, 'add', 'big.json');
  const target = { ...planCommand('git commit -m x', dir).targets[0], dir };
  const opts = (ceiling) => ({ runner: runChild, budget: makeBudget(Date.now()), ceiling });
  await assert.rejects(
    buildPayload(target, [], opts({ bytes: 1 * MiB, where: '1 MiB from the knob' })),
    (err) => err instanceof ScanFailure && /past the 1048576 .*1 MiB from the knob/.test(err.message),
  );
  const ok = await buildPayload(target, [], opts({ bytes: 2 * MiB, where: 'x' }));
  assert.ok(ok.bytes.length > 1.4 * MiB);
});

test('buildPayload sizes one object once per path it is published under, because it is scanned per path', async () => {
  const dir = repo();
  const body = catalogue(Math.round(0.6 * MiB));
  writeFileSync(join(dir, 'a.json'), body);
  writeFileSync(join(dir, 'b.json'), body);
  git(dir, 'add', 'a.json', 'b.json');
  const target = { ...planCommand('git commit -m x', dir).targets[0], dir };
  const opts = (ceiling) => ({ runner: runChild, budget: makeBudget(Date.now()), ceiling });
  await assert.rejects(
    buildPayload(target, [], opts({ bytes: 1 * MiB, where: 'x' })),
    (err) => err instanceof ScanFailure && /in 2 object\(s\)/.test(err.message),
  );
  const ok = await buildPayload(target, [], opts({ bytes: 2 * MiB, where: 'x' }));
  assert.deepEqual(ok.chunks.map((c) => c.label).sort(), ['a.json', 'b.json']);
});

test('gate: a configured ceiling REFUSES past it, before any scan', async () => {
  const dir = repo(`${BASE_CONFIG}secrets:\n  max_payload_mib: 1\n`);
  writeFileSync(join(dir, 'big.json'), catalogue(Math.round(1.5 * MiB)));
  git(dir, 'add', 'big.json');
  const verdict = await handle(commitInput(dir));
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /past the 1048576 this gate can scan/);
  assert.match(verdict.reason, /1 MiB from `secrets\.max_payload_mib`/);
});

test('gate: the default refusal says where the ceiling can be raised', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'big.json'), catalogue(MAX_PAYLOAD_BYTES + 512 * 1024));
  git(dir, 'add', 'big.json');
  const verdict = await handle(commitInput(dir));
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /the default; .*`secrets\.max_payload_mib` in \.tyran\/config\.yaml, at most 20/);
});

test('gate: a raised ceiling admits what the default refuses, and still scans it', { skip: NEEDS_SCANNER }, async () => {
  const dir = repo(`${BASE_CONFIG}secrets:\n  max_payload_mib: 12\n`);
  writeFileSync(join(dir, 'big.json'), catalogue(MAX_PAYLOAD_BYTES + 512 * 1024));
  git(dir, 'add', 'big.json');
  const verdict = await handle(commitInput(dir));
  assert.deepEqual(verdict, PASS, verdict.reason);
});

test('gate: out of time with a raised ceiling still REFUSES', async () => {
  const dir = repo(`${BASE_CONFIG}secrets:\n  max_payload_mib: 20\n`);
  writeFileSync(join(dir, 'big.json'), catalogue(MiB));
  git(dir, 'add', 'big.json');
  // The budget is spent before the gate starts: what is left is the margin.
  const verdict = await handle({ ...commitInput(dir), startedAt: Date.now() - DEADLINE_MS });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /budget|timed out|deadline/i);
});

/**
 * The directory walk, pinned line by line.
 *
 * Seven review rounds worked on `planCommand`'s walk, and two attempts
 * removed refusals 65eae5b had without anyone meaning to (reviews of
 * 4b8ca5a, M-1, and of ce8f8a4, the subshell rule). This table is the guard
 * against that: every line the round-5 and round-6 reviews executed, the
 * round-7 review's MUST and GAP rows, and the everyday lines, with the
 * verdict 65eae5b gave from three start directories. A change to the walk
 * that alters any of them fails here.
 *
 * The verdict is what the gate decides from the plan: refused (a denial or a
 * construct it cannot follow, when something is published) and the
 * directories it scans. Directory existence changes the walk, so the tree is
 * part of the fixture; paths under the temp directory are recorded relative
 * to the tree, so the table is the same on every machine.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import test from 'node:test';

import { planCommand } from '../../hooks/scripts/secrets-gate.mjs';

const corpus = JSON.parse(readFileSync(new URL('../fixtures/secrets-gate-walk-corpus.json', import.meta.url), 'utf8'));

const TMP = realpathSync(tmpdir());
const T = realpathSync(mkdtempSync(join(TMP, 'tyran-walkcorpus-')));
process.on('exit', () => rmSync(T, { recursive: true, force: true }));
for (const d of corpus.dirs) mkdirSync(join(T, d), { recursive: true });

const rel = (p) => (isAbsolute(p) && (p === TMP || p.startsWith(`${TMP}/`) || TMP.startsWith(`${p}/`)) ? relative(T, p) || '.' : p);

function verdict(line, start) {
  const plan = planCommand(line.replaceAll('$T', T), join(T, start));
  return {
    refused: plan.denials.length > 0 || plan.unmodellable.length > 0,
    targets: plan.targets.map((t) => `${rel(t.dir)}${t.scanCommit ? ' commit' : ''}${t.scanPush ? ' push' : ''}`).sort(),
  };
}

test('the corpus is the one recorded: rows, starts, and no row exempted', () => {
  assert.equal(corpus.rows.length, 222);
  assert.deepEqual(corpus.starts, ['.', 'clean', 'dirty']);
  assert.deepEqual(
    corpus.rows.filter((r) => Object.keys(r).some((k) => !['id', 'line', 'verdicts'].includes(k))).map((r) => r.id),
    [],
  );
});

test('every line gives the verdict 65eae5b gave', () => {
  const differences = [];
  for (const row of corpus.rows) {
    for (const start of corpus.starts) {
      const got = verdict(row.line, start);
      if (JSON.stringify(got) !== JSON.stringify(row.verdicts[start])) {
        differences.push(`${row.id} from ${start}: ${JSON.stringify(row.line)}\n  want ${JSON.stringify(row.verdicts[start])}\n  got  ${JSON.stringify(got)}`);
      }
    }
  }
  assert.equal(differences.length, 0, differences.join('\n'));
});

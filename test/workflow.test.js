import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCrew } from '../src/workflow.js';

test('resumes after the first fix without repeating finished steps', async (t) => {
  const runsDir = await mkdtemp(path.join(tmpdir(), 'nightshift-'));
  const previousHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = path.join(runsDir, 'omega-home');
  t.after(async () => {
    if (previousHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = previousHome;
    await rm(runsDir, { recursive: true, force: true });
  });
  const calls = [];
  const huntTests = async () => ({ flaky: [
    { test: 'first', file: 'a.test.js', runs: 2, passes: 1, fails: 1 },
    { test: 'second', file: 'b.test.js', runs: 2, passes: 1, fails: 1 },
  ], stable: [], broken: [] });
  const options = { runsDir, runId: 'test-run', huntTests };
  await assert.rejects(runCrew({ ...options, onStep(name) {
    calls.push(name);
    if (name === 'fix:first') throw new Error('simulated crash');
  } }), /simulated crash/);
  const skipped = [];
  const result = await runCrew({ ...options, onStep: (name) => calls.push(name),
    onSkip: (name) => skipped.push(name) });
  assert.deepEqual(skipped, ['hunt', 'diagnose:first', 'fix:first']);
  assert.deepEqual(calls, ['hunt', 'diagnose:first', 'fix:first', 'check:first',
    'diagnose:second', 'fix:second', 'check:second', 'report']);
  assert.equal(result.results.length, 2);
  assert.match(await readFile(path.join(runsDir, 'report.md'), 'utf8'), /first/);
  await runCrew({ ...options, onStep: () => assert.fail('completed step repeated') });
});

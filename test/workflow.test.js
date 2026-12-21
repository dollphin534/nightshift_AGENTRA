import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCrew } from '../src/workflow.js';

test('resumes completed steps, retries rejected fixes in later cycles, and keeps a proven fix', async (t) => {
  const runsDir = await mkdtemp(path.join(tmpdir(), 'nightshift-'));
  const previousHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = path.join(runsDir, 'omega-home');
  t.after(async () => {
    if (previousHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = previousHome;
    await rm(runsDir, { recursive: true, force: true });
  });
  const calls = [];
  const counts = [];
  const finding = { test: 'race', file: 'a.test.js', runs: 2, passes: 1, fails: 1 };
  const options = { runsDir, runId: 'test-run', logFile: path.join(runsDir, 'run.log'),
    maxHours: 1, maxCycles: 3, pauseSeconds: 0,
    huntTests: async ({ runs }) => { counts.push(runs); return { flaky: [finding], stable: [], broken: [] }; },
    agents: { diagnose: async () => ({ notes: 'A timing race.' }),
      review: async () => ({ verdict: 'approve', notes: 'Looks good.' }) },
    fixTest: async ({ attempt }) => ({ test: 'race', branch: 'fix-race', diffPath: null, ok: attempt > 1, notes: 'stub' }),
    guardFix: async () => ({ ok: true, notes: 'safe' }),
    prove: async () => ({ runs: 20, failures: 0 }),
  };
  await assert.rejects(runCrew({ ...options, onStep(name) {
    calls.push(name);
    if (name.includes(':fix:race')) throw new Error('simulated crash');
  } }), /simulated crash/);
  const skipped = [];
  const result = await runCrew({ ...options, onStep: (name) => calls.push(name), onSkip: (name) => skipped.push(name) });
  assert.ok(skipped.some((name) => name.includes(':fix:race')));
  assert.deepEqual(counts, [20, 21, 22]);
  assert.equal(result.restarts, 1);
  assert.equal(result.cycles, 3);
  assert.deepEqual(result.results.map((item) => item.kept), [false, true]);
  const report = await readFile(path.join(runsDir, 'report.md'), 'utf8');
  assert.match(report, /A timing race/);
  assert.match(report, /"verdict": "approve"/);
  assert.match(report, /not available/);
  const log = await readFile(options.logFile, 'utf8');
  assert.match(log, /restart run=test-run count=1/);
  assert.ok(log.trim().split('\n').every((line) => /^\d{4}-\d\d-\d\dT/.test(line)));
});

test('stops retrying a repeatedly rejected test after three cycles', async (t) => {
  const runsDir = await mkdtemp(path.join(tmpdir(), 'nightshift-limit-'));
  const previousHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = path.join(runsDir, 'omega-home');
  t.after(async () => {
    if (previousHome === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = previousHome;
    await rm(runsDir, { recursive: true, force: true });
  });
  let diagnoses = 0;
  const finding = { test: 'race', file: 'a.test.js' };
  const result = await runCrew({ runId: 'limit', runsDir, logFile: path.join(runsDir, 'run.log'),
    maxHours: 1, maxCycles: 4, pauseSeconds: 0,
    huntTests: async () => ({ flaky: [finding], stable: [], broken: [] }),
    agents: { diagnose: async () => { diagnoses++; return { notes: 'race' }; },
      review: async () => ({ verdict: 'reject', notes: 'no fix' }) },
  });
  assert.equal(result.cycles, 4);
  assert.equal(diagnoses, 3);
  assert.equal(result.results.length, 3);
  assert.ok(result.results.every((entry) => !entry.kept));
});

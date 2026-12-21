import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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
  const fixed = [];
  const reviewed = [];
  const proved = [];
  const finding = { test: 'race', file: 'a.test.js', runs: 2, passes: 1, fails: 1 };
  const options = { runsDir, runId: 'test-run', logFile: path.join(runsDir, 'run.log'),
    maxHours: 1, maxCycles: 3, pauseSeconds: 0,
    huntTests: async ({ runs }) => { counts.push(runs); return { flaky: [finding], stable: [], broken: [] }; },
    agents: { diagnose: async () => ({ notes: 'A timing race.' }),
      review: async ({ diff }) => { reviewed.push(diff); return { verdict: 'approve', notes: 'Looks good.' }; } },
    fixTest: async (args) => { fixed.push(args); return { test: 'race', branch: 'fix-race', diffPath: null, ok: args.attempt > 1, notes: 'stub' }; },
    guardFix: async () => ({ ok: true, notes: 'safe', diff: 'verified diff', commit: 'verified-commit' }),
    prove: async (args) => { proved.push(args); return { runs: 20, failures: 0 }; },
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
  assert.equal(fixed.length, 2);
  assert.equal(fixed[0].runId, 'test-run');
  assert.equal(fixed[0].runsDir, runsDir);
  assert.equal(fixed[0].diagnosis.notes, 'A timing race.');
  assert.deepEqual(reviewed, ['verified diff', 'verified diff']);
  assert.equal(proved[0].branch, 'verified-commit');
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
    fixTest: async ({ test }) => ({ test, branch: null, diffPath: null, ok: false, notes: 'stub' }),
    guardFix: async () => ({ ok: false, notes: 'stub' }),
  });
  assert.equal(result.cycles, 4);
  assert.equal(diagnoses, 3);
  assert.equal(result.results.length, 3);
  assert.ok(result.results.every((entry) => !entry.kept));
});

test('default fixer and guard resume a real committed fix and proof', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crew-real-fix-'));
  const repo = path.join(dir, 'repo');
  const target = path.join(repo, 'target');
  const testFile = path.join(target, 'race.test.cjs');
  await mkdir(target, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
  git('init', '-q');
  const original = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('race', () => {\n  const n = Math.random();\n  assert.equal(n, 1);\n});\n";
  await writeFile(testFile, original);
  git('add', '.'); git('commit', '-qm', 'base');
  const executable = path.join(dir, 'tirion');
  await writeFile(executable, `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst file = 'race.test.cjs';\nfs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Math.random()', '1'));\nfs.appendFileSync(process.env.FIX_CALLS, 'x');\n`);
  await chmod(executable, 0o755);
  const previous = {};
  for (const [key, value] of Object.entries({ TARGET_DIR: target, TIRION_BIN: executable,
    OMEGA_HOME: path.join(dir, 'omega'), FIX_CALLS: path.join(dir, 'calls'), OMEGA_MODEL: '' })) {
    previous[key] = process.env[key]; process.env[key] = value;
  }
  t.after(async () => {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  const finding = { test: 'race', file: testFile, runs: 2, passes: 1, fails: 1 };
  const options = { runId: 'real-defaults', runsDir: path.join(dir, 'runs'), logFile: path.join(dir, 'log'),
    maxHours: 1, maxCycles: 1, pauseSeconds: 0,
    huntTests: async () => ({ flaky: [finding], stable: [], broken: [] }),
    agents: { diagnose: async () => ({ notes: 'randomness' }), review: async () => ({ verdict: 'approve', notes: 'deterministic' }) },
  };
  await assert.rejects(runCrew({ ...options, onStep(name) {
    if (name.includes(':fix:race')) throw new Error('simulated interruption');
  } }), /simulated interruption/);
  const result = await runCrew(options);
  assert.equal(await readFile(path.join(dir, 'calls'), 'utf8'), 'x');
  assert.equal(await readFile(testFile, 'utf8'), original);
  assert.equal(result.results[0].guard.ok, true, result.results[0].guard.notes);
  assert.deepEqual(result.results[0].proof, { runs: 20, failures: 0 });
  assert.equal(result.results[0].kept, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCrew } from '../src/workflow.js';
import { originalExampleTest } from './target-fixture.js';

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
  const gates = [];
  const finding = { test: 'race', file: 'a.test.js', runs: 2, passes: 1, fails: 1 };
  const options = { runsDir, runId: 'test-run', logFile: path.join(runsDir, 'run.log'),
    maxHours: 1, maxCycles: 3, pauseSeconds: 0,
    huntTests: async ({ runs }) => { counts.push(runs); return { flaky: [finding], stable: [], broken: [] }; },
    agents: { diagnose: async () => ({ notes: 'A timing race.' }),
      review: async ({ diff }) => { reviewed.push(diff); return { verdict: 'approve', notes: 'Looks good.' }; } },
    fixTest: async (args) => { fixed.push(args); return { test: 'race', branch: 'fix-race', diffPath: null, ok: args.attempt > 1, notes: 'stub' }; },
    guardFix: async () => ({ ok: true, notes: 'safe', diff: 'verified diff', commit: 'verified-commit' }),
    prove: async (args) => { proved.push(args); return { runs: 20, failures: 0 }; },
    runGate: async (args) => { gates.push(args); return { verdict: 'passed', reason: 'OK', prUrl: 'https://example.test/pull/1' }; },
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
  assert.deepEqual(gates, [{ branch: 'fix-race', commit: 'verified-commit', test: 'race',
    cwd: path.resolve(process.env.TARGET_DIR || './target') }]);
  assert.equal(result.results[1].sonar.verdict, 'passed');
  const report = await readFile(path.join(runsDir, 'report.md'), 'utf8');
  assert.match(report, /A timing race/);
  assert.match(report, /"verdict": "approve"/);
  assert.match(report, /https:\/\/example\.test\/pull\/1/);
  assert.match(report, /"verdict": "passed"/);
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

test('the PR gate runs only after local approval and controls whether the fix is kept', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nightshift-gate-'));
  const previousHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = path.join(dir, 'omega');
  t.after(async () => {
    if (previousHome === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  let calls = 0;
  const finding = { test: 'race', file: 'test.js' };
  const options = { runsDir: dir, logFile: path.join(dir, 'log'), maxHours: 1, maxCycles: 1, pauseSeconds: 0,
    huntTests: async () => ({ flaky: [finding], stable: [], broken: [] }),
    agents: { diagnose: async () => ({ notes: 'race' }), review: async () => ({ verdict: 'approve' }) },
    fixTest: async () => ({ test: 'race', ok: true, branch: 'candidate', diffPath: null }),
    guardFix: async () => ({ ok: true, diff: 'safe', commit: 'verified-commit' }),
    prove: async () => ({ runs: 20, failures: 0 }), sonarRequired: true,
  };
  for (const verdict of ['passed', 'failed', 'unavailable', 'timed_out', 'pending']) {
    const result = await runCrew({ ...options, runId: verdict,
      runGate: async () => { calls++; return { verdict, reason: 'fixture', prUrl: 'https://example.test/pr/4' }; } });
    assert.equal(result.results[0].kept, verdict === 'passed');
    assert.equal(result.results[0].sonar.verdict, verdict);
  }
  assert.equal(calls, 5);
  for (const [verdict, expected] of [['timed_out', true], ['unavailable', true], ['failed', false]]) {
    const result = await runCrew({ ...options, runId: `optional-${verdict}`, sonarRequired: false,
      runGate: async () => ({ verdict, reason: 'fixture', prUrl: null }) });
    assert.equal(result.results[0].kept, expected);
  }
  let replayCalls = 0;
  const replay = { ...options, runId: 'gate-restart', runGate: async () => {
    replayCalls++;
    return { verdict: 'passed', reason: 'OK', prUrl: 'https://example.test/pr/5' };
  } };
  await assert.rejects(runCrew({ ...replay, onStep(name) {
    if (name.includes(':gate:race')) throw new Error('crash after gate');
  } }), /crash after gate/);
  const skipped = [];
  const resumed = await runCrew({ ...replay, onSkip: (name) => skipped.push(name) });
  assert.equal(replayCalls, 2);
  assert.equal(resumed.results[0].kept, true);
  assert.ok(!skipped.some((name) => name.includes(':gate:race')));
  for (const [name, override] of [
    ['guard', { guardFix: async () => ({ ok: false }) }],
    ['review', { agents: { ...options.agents, review: async () => ({ verdict: 'reject' }) } }],
    ['proof', { prove: async () => ({ runs: 20, failures: 1 }) }],
  ]) {
    const result = await runCrew({ ...options, ...override, runId: name, runGate: async () => { throw new Error('must not run'); } });
    assert.equal(result.results[0].sonar.verdict, 'not_run');
    assert.equal(result.results[0].kept, false);
  }
});

test('resuming an incomplete cycle revalidates the gate and can recover from another interruption', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nightshift-gate-revalidate-'));
  const previousHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = path.join(dir, 'omega');
  t.after(async () => {
    if (previousHome === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  let gateCalls = 0;
  let fixCalls = 0;
  let liveVerdict = 'passed';
  const gateArgs = [];
  const options = { runId: 'revalidate', runsDir: dir, logFile: path.join(dir, 'log'),
    maxHours: 1, maxCycles: 1, pauseSeconds: 0, sonarRequired: true,
    huntTests: async () => ({ flaky: [{ test: 'race', file: 'test.js' }] }),
    agents: { diagnose: async () => ({}), review: async () => ({ verdict: 'approve' }) },
    fixTest: async () => { fixCalls++; return { ok: true, branch: 'candidate' }; },
    guardFix: async () => ({ ok: true, diff: 'safe', commit: 'verified-commit' }),
    prove: async () => ({ runs: 20, failures: 0 }),
    runGate: async (args) => { gateCalls++; gateArgs.push(args); return { verdict: liveVerdict, reason: 'live', prUrl: 'https://example.test/pr/1' }; },
  };
  const crash = { onStep(name) { if (name.includes(':gate:race')) throw new Error('interrupted'); } };
  await assert.rejects(runCrew({ ...options, ...crash }), /interrupted/);
  liveVerdict = 'failed'; // The PR head or the gate can change after the checkpoint.
  await assert.rejects(runCrew({ ...options, ...crash }), /interrupted/);
  const result = await runCrew(options);
  assert.equal(gateCalls, 3);
  assert.equal(fixCalls, 1);
  assert.deepEqual(gateArgs, [gateArgs[0], gateArgs[0], gateArgs[0]]);
  assert.equal(result.results[0].sonar.verdict, 'failed');
  assert.equal(result.results[0].kept, false);
});

test('credential-bearing step data and errors never enter logs, reports or checkpoints', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nightshift-secret-'));
  const previous = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, SONAR_TOKEN: process.env.SONAR_TOKEN, OMEGA_HOME: process.env.OMEGA_HOME };
  process.env.GITHUB_TOKEN = 'fake-github-token-9281';
  process.env.SONAR_TOKEN = 'fake-sonar-token-9281';
  process.env.OMEGA_HOME = path.join(dir, 'omega');
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const options = { runsDir: dir, logFile: path.join(dir, 'log'), runId: 'secret-check',
    maxHours: 1, maxCycles: 1, pauseSeconds: 0,
    huntTests: async () => ({ flaky: [{ test: 'race', file: 'x', failureOutput: 'fake-github-token-9281' }], stable: [], broken: [] }) };
  await assert.rejects(runCrew(options), /credentials detected/);
  for (const file of ['log', 'report.md', 'workflow-runs.json']) {
    const contents = await readFile(path.join(dir, file), 'utf8');
    assert.doesNotMatch(contents, /fake-(?:github|sonar)-token-9281/);
  }
  await assert.rejects(runCrew({ ...options, runId: 'error-check',
    huntTests: async () => { throw new Error('failure fake-sonar-token-9281'); } }), (error) => {
      assert.doesNotMatch(error.message, /fake-sonar-token-9281/);
      return true;
    });
  assert.doesNotMatch(await readFile(path.join(dir, 'log'), 'utf8'), /fake-(?:github|sonar)-token-9281/);
});

test('default fixer and guard resume a real committed fix and proof', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crew-real-fix-'));
  const repo = path.join(dir, 'repo');
  const target = path.join(repo, 'target');
  const testFile = path.join(target, 'test', 'example.test.js');
  await mkdir(path.join(target, 'src'), { recursive: true });
  await mkdir(path.join(target, 'test'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
  git('init', '-q');
  const original = await originalExampleTest();
  await writeFile(testFile, original);
  for (const file of ['package.json', 'src/helpers.js']) {
    await writeFile(path.join(target, file), await readFile(new URL(`../target/${file}`, import.meta.url)));
  }
  git('add', '.'); git('commit', '-qm', 'base');
  const executable = path.join(dir, 'tirion');
  const patch = 'diff --git a/target/test/example.test.js b/target/test/example.test.js\n' +
    '--- a/target/test/example.test.js\n+++ b/target/test/example.test.js\n' +
    '@@ -32,7 +32,7 @@\n' +
    '   let initialized = false;\n' +
    '   const setup = () => { initialized = true; };\n' +
    '   const check = () => { assert.equal(initialized, true); };\n' +
    '-  const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];\n' +
    '+  const operations = [setup, check];\n' +
    '   for (const operation of operations) {\n' +
    '     await t.test(operation === setup ? \'setup\' : \'check\', operation);\n' +
    '   }\n';
  await writeFile(executable, `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.FIX_CALLS, 'x');\nprocess.stdout.write(${JSON.stringify(patch)});\n`);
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
  const finding = { test: 'setup precedes the order-dependent check', file: testFile, runs: 2, passes: 1, fails: 1 };
  const options = { runId: 'real-defaults', runsDir: path.join(dir, 'runs'), logFile: path.join(dir, 'log'),
    maxHours: 1, maxCycles: 1, pauseSeconds: 0,
    huntTests: async () => ({ flaky: [finding], stable: [], broken: [] }),
    agents: { diagnose: async () => ({ notes: 'randomness' }), review: async () => ({ verdict: 'approve', notes: 'deterministic' }) },
    runGate: async () => ({ verdict: 'passed', reason: 'OK', prUrl: 'https://example.test/pull/2' }),
  };
  await assert.rejects(runCrew({ ...options, onStep(name) {
    if (name.includes(':fix:')) throw new Error('simulated interruption');
  } }), /simulated interruption/);
  const result = await runCrew(options);
  assert.equal(await readFile(path.join(dir, 'calls'), 'utf8'), 'x');
  assert.equal(await readFile(testFile, 'utf8'), original);
  assert.equal(result.results[0].guard.ok, true, result.results[0].guard.notes);
  assert.deepEqual(result.results[0].proof, { runs: 20, failures: 0 });
  assert.equal(result.results[0].kept, true);
});

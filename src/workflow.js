import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createOmega, defineWorkflow, toolStep, FileWorkflowRunStore } from '@future-agi/omega-core';
import { hunt } from './hunter.js';
import { createAgents } from './agents.js';
import { proveFix } from './proof.js';
import { runFixer } from './fixer.js';
import { guardFix as defaultGuardFix } from './guard.js';
import { gatekeeper } from './gatekeeper.js';
import { assertNoCredentials, redactCredentials } from './credentials.js';

function stepKey(runId, name, identity = '') {
  const digest = createHash('sha256').update(JSON.stringify([runId, name, identity])).digest('hex');
  return `nightshift-${digest}`;
}

function setting(value, name, { integer = false, allowZero = false } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0) || (integer && !Number.isSafeInteger(number))) {
    throw new Error(`${name} must be ${allowZero ? 'a non-negative' : 'a positive'} ${integer ? 'integer' : 'number'}`);
  }
  return number;
}

export async function runCrew({ runId = process.env.RUN_ID || 'nightly',
  runsDir = process.env.RUNS_DIR || 'runs', logFile = process.env.LOG_FILE || 'runs/nightshift.log',
  maxHours = process.env.MAX_HOURS || 6, maxCycles = process.env.MAX_CYCLES || 1000,
  pauseSeconds = process.env.CYCLE_PAUSE_SECONDS ?? 120, huntTests = hunt,
  onStep = () => {}, onSkip = () => {}, onStepStart = () => {}, agents = createAgents(),
  fixTest = runFixer, guardFix = defaultGuardFix,
  prove = proveFix, runGate = gatekeeper, sonarRequired = process.env.SONAR_GATE_REQUIRED !== 'false',
  now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('RUN_ID must not be empty');
  assertNoCredentials([runId, runsDir, logFile]);
  maxHours = setting(maxHours, 'MAX_HOURS');
  maxCycles = setting(maxCycles, 'MAX_CYCLES', { integer: true });
  pauseSeconds = setting(pauseSeconds, 'CYCLE_PAUSE_SECONDS', { allowZero: true });
  const directory = path.resolve(runsDir);
  const logfile = path.resolve(logFile);
  await mkdir(directory, { recursive: true });
  await mkdir(path.dirname(logfile), { recursive: true });
  const store = new FileWorkflowRunStore(path.join(directory, 'workflow-runs.json'));
  const app = createOmega();
  let cycle = 0;
  let currentStep = 'startup';
  let startedAt = now();
  const log = (message) => appendFile(logfile, `${new Date(now()).toISOString()} ${redactCredentials(message).replace(/[\r\n]+/g, ' ')}\n`);
  const timer = setInterval(() => {
    void log(`heartbeat cycle=${cycle} step=${currentStep} elapsed_seconds=${Math.floor((now() - startedAt) / 1000)}`).catch((error) => console.error(redactCredentials(error.message)));
  }, 5 * 60 * 1000);
  timer.unref();

  async function step(name, identity, execute, metadata = {}, { reuse = true } = {}) {
    assertNoCredentials([name, identity, metadata]);
    currentStep = name;
    const id = stepKey(runId, name, identity);
    await log(`step start ${name}`);
    try {
      const existing = await store.get(id);
      if (reuse && existing?.status === 'succeeded') {
        assertNoCredentials(existing.run.output);
        await onSkip(name);
        await log(`step end ${name} skipped=true`);
        return existing.run.output;
      }
      const action = {
        name: 'nightshift_action', description: 'Execute one Night Shift operation',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => { await onStepStart(name); return execute(); },
      };
      const workflow = defineWorkflow({ name: 'Night Shift step', id: 'nightshift-step',
        steps: [toolStep('action', action)] });
      const input = { input: {} };
      const result = await app.runWorkflow(workflow, input.input);
      if (result.status !== 'succeeded') throw new Error(`Workflow step ${name} failed: ${JSON.stringify(result.steps)}`);
      assertNoCredentials(result.output);
      await store.save({ workflow: workflow.workflow, input, run: { ...result, id },
        metadata: { runId, step: name, identity, ...metadata } });
      await log(`step end ${name} skipped=false`);
      await onStep(name, result.output);
      return result.output;
    } catch (error) {
      const message = redactCredentials(error?.message || String(error));
      await log(`step end ${name} error=${message}`);
      if (message !== error?.message) throw new Error(message);
      throw error;
    }
  }

  let state = { cycles: 0, attempts: {}, results: [] };
  let restarts = 0;
  const reportPath = path.join(directory, 'report.md');
  async function report(final = false) {
    const wins = state.results.filter((item) => item.kept);
    const failures = state.results.filter((item) => !item.kept);
    const text = `# Night Shift report\n\nRun: ${runId}\nCycles: ${state.cycles}\nRestarts: ${restarts}\nFinal: ${final}\n\n` +
      `## Wins\n\n\`\`\`json\n${JSON.stringify(wins, null, 2)}\n\`\`\`\n\n` +
      `## Failures, diagnoses, reviews and guards\n\n\`\`\`json\n${JSON.stringify(failures, null, 2)}\n\`\`\`\n\n` +
      `## Sonar gate\n\n\`\`\`json\n${JSON.stringify(state.results.map(({ finding, sonar }) => ({ test: finding.test, ...sonar })), null, 2)}\n\`\`\`\n`;
    await writeFile(reportPath, redactCredentials(text));
  }

  try {
    const session = await step('run:start', '', () => ({ startedAt: now() }));
    startedAt = session.startedAt;
    const before = await store.list();
    restarts = before.filter((record) => record.metadata?.runId === runId && record.metadata?.kind === 'session').length;
    await step(`session:${randomUUID()}`, '', () => ({ time: now() }), { kind: 'session' });
    if (restarts) await log(`restart run=${runId} count=${restarts}`);
    else await log(`start run=${runId} restarts=0`);
    const records = await store.list();
    const completed = records.filter((record) => record.metadata?.runId === runId && record.metadata?.kind === 'cycle' && record.status === 'succeeded')
      .sort((a, b) => a.metadata.cycle - b.metadata.cycle);
    if (completed.length) {
      state = completed[completed.length - 1].run.output;
      assertNoCredentials(state);
    }
    const deadline = startedAt + maxHours * 3600000;
    while (state.cycles < maxCycles && now() < deadline) {
      cycle = state.cycles + 1;
      let number = 0;
      const cycleStep = (name, identity, execute, metadata) =>
        step(`cycle:${cycle}:step:${++number}:${name}`, identity, execute, metadata);
      const findings = await cycleStep('hunt', '', () => huntTests({ runs: Math.min(100, 20 + cycle - 1), logFile: logfile }));
      for (const finding of findings.flaky) {
        const identity = JSON.stringify([finding.file, finding.test]);
        const previous = state.attempts[identity] || { count: 0, kept: false };
        if (previous.kept || previous.count >= 3) continue;
        const diagnosis = await cycleStep(`diagnose:${finding.test}`, identity, async () => agents.diagnose({
          test: finding.test, file: finding.file,
          contents: process.env.OMEGA_MODEL && finding.file ? await readFile(finding.file, 'utf8') : '',
          failureOutput: finding.failureOutput || 'No failure output was captured.',
        }));
        const fix = await cycleStep(`fix:${finding.test}`, identity, async () => {
          try { return await fixTest({ test: finding.test, finding, diagnosis, attempt: previous.count + 1, cycle, runId, runsDir: directory }); }
          catch (error) { return { test: finding.test, branch: null, diffPath: null, ok: false, notes: `Fix failed: ${error.message}` }; }
        });
        const check = await cycleStep(`check:${finding.test}`, identity, async () => {
          let guard;
          try { guard = await guardFix({ test: finding.test, finding, fix, diagnosis, runId, runsDir: directory }); }
          catch (error) { guard = { ok: false, notes: `Guard failed: ${error.message}` }; }
          let reviewer;
          try {
            const diff = guard.diff ?? (fix.diffPath ? await readFile(fix.diffPath, 'utf8') : '');
            const result = await agents.review({ test: finding.test, diff });
            reviewer = { ...result, verdict: result.verdict || 'not available' };
          } catch (error) { reviewer = { verdict: 'reject', ok: false, notes: `Review failed: ${error.message}` }; }
          let proof = { skipped: true, reason: 'Fix, guard, or reviewer did not approve.' };
          if (fix.ok && fix.branch && guard.ok && reviewer.verdict === 'approve') {
            try { proof = await prove({ test: finding, branch: guard.commit || fix.branch, runs: 20 }); }
            catch (error) { proof = { runs: 0, failures: 0, error: error.message }; }
          }
          return { guard, reviewer, proof,
            kept: Boolean(fix.ok && fix.branch && guard.ok && reviewer.verdict === 'approve' && proof.runs > 0 && proof.failures === 0) };
        });
        let sonar = { verdict: 'not_run', reason: 'Local checks did not pass.', prUrl: null };
        if (check.kept) {
          // Keep gate checkpoints separate without renumbering prior steps. Gate
          // results are snapshots: an incomplete cycle must revalidate live state.
          sonar = await step(`cycle:${cycle}:gate:${finding.test}`, identity, async () => {
            if (!check.guard.commit) return { verdict: 'unavailable', reason: 'Guard did not provide a verified commit.', prUrl: null };
            try { return await runGate({ branch: fix.branch, commit: check.guard.commit, test: finding.test,
              cwd: path.resolve(process.env.TARGET_DIR || './target') }); }
            catch { return { verdict: 'unavailable', reason: 'Gatekeeper failed.', prUrl: null }; }
          }, {}, { reuse: false });
        }
        const kept = check.kept && (sonar.verdict === 'passed' ||
          (!sonarRequired && ['unavailable', 'timed_out', 'pending'].includes(sonar.verdict)));
        state.attempts[identity] = { count: previous.count + 1, kept };
        state.results.push({ cycle, attempt: previous.count + 1, finding, diagnosis, fix, ...check, sonar, kept });
      }
      state.cycles = cycle;
      await cycleStep('report', '', async () => { await report(); return { path: reportPath }; });
      state = await cycleStep('complete', '', () => state, { kind: 'cycle', cycle });
      await log(`cycle end cycle=${cycle} wins=${state.results.filter((item) => item.kept).length}`);
      if (state.cycles < maxCycles && now() < deadline && pauseSeconds > 0) {
        currentStep = 'pause';
        await sleep(Math.min(pauseSeconds * 1000, Math.max(0, deadline - now())));
      }
    }
    await report(true);
    await log(`stop run=${runId} cycle=${state.cycles} restarts=${restarts}`);
    return { runId, ...state, restarts, report: { path: reportPath } };
  } catch (error) {
    await report(true);
    const message = redactCredentials(error?.message || String(error));
    await log(`stop run=${runId} error=${message}`);
    if (message !== error?.message) throw new Error(message);
    throw error;
  } finally {
    clearInterval(timer);
  }
}

export function main() {
  return runCrew({
    onSkip: (name) => console.log(`SKIPPED ${redactCredentials(name)}`),
    onStepStart: async (name) => {
      if (process.env.NIGHTSHIFT_PLUG_TEST === '1' && name.includes(':fix:')) {
        console.log(`PLUG_TEST_IN_FIX ${name}`);
        await new Promise(() => setInterval(() => {}, 1000));
      }
    },
  }).then((result) => console.log(redactCredentials(JSON.stringify(result, null, 2)))).catch((error) => {
    console.error(redactCredentials(error?.stack || String(error)));
    process.exitCode = 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();

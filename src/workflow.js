import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createOmega, defineWorkflow, toolStep, FileWorkflowRunStore } from '@future-agi/omega-core';
import { hunt } from './hunter.js';
import { createAgents } from './agents.js';

// Each operation is its own Omega workflow run. The deterministic store key
// binds its result to the caller's run ID and to the test's full identity.
function stepKey(runId, name, identity = '') {
  const digest = createHash('sha256').update(JSON.stringify([runId, name, identity])).digest('hex');
  return `nightshift-${digest}`;
}

export async function runCrew({ runId = process.env.RUN_ID || 'nightly',
  runsDir = process.env.RUNS_DIR || 'runs', huntTests = hunt, onStep = () => {},
  onSkip = () => {}, onStepStart = () => {}, agents = createAgents() } = {}) {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('RUN_ID must not be empty');
  const directory = path.resolve(runsDir);
  await mkdir(directory, { recursive: true });
  const store = new FileWorkflowRunStore(path.join(directory, 'workflow-runs.json'));
  const app = createOmega();

  async function step(name, identity, execute) {
    const id = stepKey(runId, name, identity);
    const existing = await store.get(id);
    if (existing?.status === 'succeeded') {
      await onSkip(name);
      return existing.run.output;
    }
    const action = {
      name: 'nightshift_action',
      description: 'Execute one Night Shift operation',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        await onStepStart(name);
        return execute();
      },
    };
    const workflow = defineWorkflow({ name: 'Night Shift step', id: 'nightshift-step',
      steps: [toolStep('action', action)] });
    const input = { input: {} };
    const result = await app.runWorkflow(workflow, input.input);
    if (result.status !== 'succeeded') {
      throw new Error(`Workflow step ${name} failed: ${JSON.stringify(result.steps)}`);
    }
    await store.save({ workflow: workflow.workflow, input,
      run: { ...result, id }, metadata: { runId, step: name, identity } });
    await onStep(name, result.output);
    return result.output;
  }

  const findings = await step('hunt', '', () => huntTests());
  const results = [];
  for (const finding of findings.flaky) {
    const identity = JSON.stringify([finding.file, finding.test]);
    const diagnosis = await step(`diagnose:${finding.test}`, identity, async () => agents.diagnose({
      test: finding.test, file: finding.file,
      contents: process.env.OMEGA_MODEL && finding.file ? await readFile(finding.file, 'utf8') : '',
      failureOutput: finding.failureOutput || 'No failure output was captured.',
    }));
    const fix = await step(`fix:${finding.test}`, identity, () => ({
      test: finding.test, branch: null, diffPath: null, ok: false, notes: 'Fix pending (stub).',
    }));
    const check = await step(`check:${finding.test}`, identity, async () => agents.review({
      test: finding.test, diff: fix.diffPath ? await readFile(fix.diffPath, 'utf8') : '',
    }));
    results.push({ finding, diagnosis, fix, check });
  }
  const reportPath = path.join(directory, 'report.md');
  const report = await step('report', '', async () => {
    const text = `# Night Shift report\n\nRun: ${runId}\n\n` +
      `## Hunt results\n\n\`\`\`json\n${JSON.stringify(findings, null, 2)}\n\`\`\`\n\n` +
      `## Flaky test results\n\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\`\n`;
    await writeFile(reportPath, text);
    return { path: reportPath };
  });
  return { runId, findings, results, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCrew({
    onSkip: (name) => console.log(`SKIPPED ${name}`),
    onStepStart: async (name) => {
      if (process.env.NIGHTSHIFT_PLUG_TEST === '1' && name.startsWith('fix:')) {
        console.log(`PLUG_TEST_IN_FIX ${name}`);
        await new Promise(() => setInterval(() => {}, 1000));
      }
    },
  }).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isolatedEnv, redactCredentials } from '../src/credentials.js';

// Isolate the drill from real runs and make the hunter's flaky result
// deterministic: the fixture passes and fails on alternating invocations.
const root = await mkdtemp(path.join(tmpdir(), 'nightshift-plug-'));
const target = path.join(root, 'target');
await mkdir(target);
await writeFile(path.join(target, 'alternating.test.cjs'), `
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const file = process.env.PLUG_COUNTER;
let count = 0;
try { count = Number(fs.readFileSync(file, 'utf8')); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
fs.writeFileSync(file, String(count + 1));
test('alternating fixture', () => assert.equal(count % 2, 0));
`);
const env = { ...isolatedEnv(), RUN_ID: `plug-${randomUUID()}`,
  RUNS_DIR: path.join(root, 'runs'), TARGET_DIR: target, OMEGA_MODEL: '',
  MAX_CYCLES: '1', CYCLE_PAUSE_SECONDS: '0',
  LOG_FILE: path.join(root, 'runs', 'hunt.log'), OMEGA_HOME: path.join(root, 'omega'),
  PLUG_COUNTER: path.join(root, 'counter') };

function run(first) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/workflow.js'], { env: { ...env,
      NIGHTSHIFT_PLUG_TEST: first ? '1' : '0' }, detached: true,
    stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    let killed = false;
    const timer = setTimeout(() => {
      process.kill(-child.pid, 'SIGKILL');
      reject(new Error('Timed out waiting for crew'));
    }, 30000);
    child.stdout.on('data', (data) => {
      output += data;
      if (first && !killed && output.includes('PLUG_TEST_IN_FIX ')) {
        killed = true;
        console.log('First run reached the first fix; sending SIGKILL to the process group.');
        process.kill(-child.pid, 'SIGKILL');
      }
    });
    child.stderr.on('data', (data) => { errors += data; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (first && killed && signal === 'SIGKILL') return resolve(output);
      if (!first && code === 0) return resolve(output);
      reject(new Error(`Crew failed (code=${code}, signal=${signal}): ${redactCredentials(errors)}\n${redactCredentials(output)}`));
    });
  });
}

try {
  console.log(`Run ID: ${env.RUN_ID}`);
  await run(true);
  const output = await run(false);
  const skipped = output.split(/\r?\n/).filter((line) => line.startsWith('SKIPPED '));
  if (!skipped.some((line) => line.includes(':hunt')) || !skipped.some((line) => line.includes(':diagnose:alternating fixture')) ||
      skipped.some((line) => line.includes(':fix:alternating fixture'))) {
    throw new Error(`Unexpected skipped steps: ${JSON.stringify(skipped)}`);
  }
  console.log('Steps skipped on the second run:');
  for (const line of skipped) console.log(line);
  console.log('The interrupted fix ran on the second run, and the crew completed.');
} finally {
  await rm(root, { recursive: true, force: true });
}

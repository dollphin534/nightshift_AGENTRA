import { execFile } from 'node:child_process';
import { appendFile, mkdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedEnv, assertNoCredentials, redactCredentials } from './credentials.js';

const reporter = fileURLToPath(new URL('./hunter-reporter.js', import.meta.url));

// Parse the JSON lines emitted by the test runner reporter. Skips, TODOs, and
// suites are not test outcomes; each source location identifies a separate test.
export function parseResults(output) {
  return output.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    const { type, data } = JSON.parse(line);
    if ((type !== 'test:pass' && type !== 'test:fail') || !data ||
        data.skip || data.todo || data.details?.type === 'suite') return [];
    const outcome = { test: data.name, file: data.file ?? null, line: data.line ?? null,
      column: data.column ?? null, passed: type === 'test:pass' };
    if (!outcome.passed && data.details?.error) outcome.failureOutput = JSON.stringify(data.details.error);
    return [outcome];
  });
}

export async function hunt({ targetDir = process.env.TARGET_DIR || './target',
  runs = process.env.RUNS || 20, logFile = process.env.LOG_FILE || 'runs/nightshift.log' } = {}) {
  runs = Number(runs);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('RUNS must be a positive integer');
  const target = path.resolve(targetDir);
  assertNoCredentials([target, logFile, process.execPath, reporter]);
  await mkdir(path.dirname(path.resolve(logFile)), { recursive: true });
  const records = new Map();
  for (let run = 1; run <= runs; run++) {
    // TAP is produced as requested; the parallel structured reporter preserves
    // source locations, which TAP omits for successful tests.
    const result = await new Promise((resolve) => {
      execFile(process.execPath, ['--test', '--test-reporter=tap',
        `--test-reporter=${reporter}`, `--test-reporter-destination=${devNull}`,
        '--test-reporter-destination=stdout'], { cwd: target, env: isolatedEnv(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({
        stdout, stderr, status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        signal: error?.signal, error: error && typeof error.code !== 'number' && !error.signal ? error : null,
      }));
    });
    await appendFile(logFile, `${new Date().toISOString()} run=${run} exit=${result.status ?? 'error'}\n`);
    if (result.error) throw new Error(redactCredentials(result.error.message));
    if (result.signal || (result.status !== 0 && result.status !== 1)) {
      throw new Error(`Test runner failed: ${redactCredentials(result.stderr || result.signal || result.status)}`);
    }
    assertNoCredentials(result.stdout);
    const outcomes = parseResults(result.stdout);
    if (!outcomes.length && result.status !== 0) throw new Error(`Test runner produced no test results: ${redactCredentials(result.stderr)}`);
    for (const outcome of outcomes) {
      const key = JSON.stringify([outcome.file, outcome.line, outcome.column, outcome.test]);
      if (!records.has(key)) records.set(key, { test: outcome.test, file: outcome.file, runs: 0, passes: 0, fails: 0 });
      const record = records.get(key);
      record.runs++;
      record[outcome.passed ? 'passes' : 'fails']++;
      if (outcome.failureOutput) record.failureOutput = outcome.failureOutput;
    }
  }
  const result = { flaky: [], stable: [], broken: [] };
  for (const record of records.values()) {
    result[record.passes && record.fails ? 'flaky' : record.fails ? 'broken' : 'stable'].push(record);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  hunt().then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

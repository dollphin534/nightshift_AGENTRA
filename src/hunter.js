import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertNoCredentials, redactCredentials } from './credentials.js';
import { runContainerTests } from './container.js';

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
  runs = process.env.RUNS || 20, logFile = process.env.LOG_FILE || 'runs/nightshift.log' } = {},
  runner = runContainerTests) {
  runs = Number(runs);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('RUNS must be a positive integer');
  const target = path.resolve(targetDir);
  assertNoCredentials([target, logFile]);
  await mkdir(path.dirname(path.resolve(logFile)), { recursive: true });
  const records = new Map();
  for (let run = 1; run <= runs; run++) {
    const result = await runner({ target, runIndex: run });
    await appendFile(logFile, `${new Date().toISOString()} run=${run} exit=${result.status ?? 'error'}\n`);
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

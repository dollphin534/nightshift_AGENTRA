import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hunt, parseResults } from '../src/hunter.js';

test('parses pass and fail events and ignores skipped tests and suites', () => {
  const output = [
    '{"type":"test:pass","data":{"name":"works","file":"/project/a.test.js","line":2,"column":1,"details":{"type":"test"}}}',
    '{"type":"test:fail","data":{"name":"fails","file":"/project/a.test.js","line":3,"column":1,"details":{"type":"test"}}}',
    '{"type":"test:pass","data":{"name":"skipped","skip":true}}',
    '{"type":"test:pass","data":{"name":"suite","details":{"type":"suite"}}}',
  ].join('\n');
  assert.deepEqual(parseResults(output), [
    { test: 'works', file: '/project/a.test.js', line: 2, column: 1, passed: true },
    { test: 'fails', file: '/project/a.test.js', line: 3, column: 1, passed: false },
  ]);
});

test('hunt delegates every run asynchronously and records outcomes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hunter-'));
  try {
    const logFile = path.join(dir, 'run.log');
    const calls = [];
    let heartbeat = false;
    const runner = async (options) => {
      calls.push(options);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(heartbeat, true);
      return { status: options.runIndex === 1 ? 0 : 1, signal: null, stderr: '',
        stdout: JSON.stringify({ type: options.runIndex === 1 ? 'test:pass' : 'test:fail',
          data: { name: 'slow', file: path.join(dir, 'slow.test.cjs'), line: 1 } }) };
    };
    setTimeout(() => { heartbeat = true; }, 1);
    const result = await hunt({ targetDir: dir, runs: 2, logFile }, runner);
    assert.deepEqual(calls, [{ target: dir, runIndex: 1 }, { target: dir, runIndex: 2 }]);
    assert.equal(result.flaky[0].test, 'slow');
    assert.equal(result.flaky[0].passes, 1);
    assert.equal(result.flaky[0].fails, 1);
    assert.match(await readFile(logFile, 'utf8'), /^\d{4}-.* run=1 exit=0\n\d{4}-.* run=2 exit=1\n$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hunt fails closed on runner errors, signals, and missing failure results', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hunter-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { targetDir: dir, runs: 1, logFile: path.join(dir, 'run.log') };
  await assert.rejects(hunt(options, async () => { throw new Error('container unavailable'); }), /container unavailable/);
  await assert.rejects(hunt(options, async () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' })), /SIGKILL/);
  await assert.rejects(hunt(options, async () => ({ status: 1, signal: null, stdout: '', stderr: '' })), /no test results/);
  await assert.rejects(hunt(options, async () => ({ status: 125, signal: null, stdout: '', stderr: 'container error' })), /container error/);
});

test('retains captured failure details for diagnosis', () => {
  const output = JSON.stringify({ type: 'test:fail', data: { name: 'race', file: 'a.js',
    details: { type: 'test', error: { cause: { actual: 'second', expected: 'first' } } } } });
  const [result] = parseResults(output);
  assert.deepEqual(JSON.parse(result.failureOutput), { cause: { actual: 'second', expected: 'first' } });
});

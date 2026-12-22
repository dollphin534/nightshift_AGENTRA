import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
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

test('hunt leaves the event loop responsive while a test run is active', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hunter-'));
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    await writeFile(path.join(dir, 'slow.test.cjs'), `
      const test = require('node:test');
      const { existsSync } = require('node:fs');
      test('slow', async () => {
        const deadline = Date.now() + 2000;
        while (!existsSync('heartbeat') && Date.now() < deadline)
          await new Promise(r => setTimeout(r, 20));
        if (!existsSync('heartbeat')) throw new Error('heartbeat did not run');
      });
    `);
    const logFile = path.join(dir, 'run.log');
    const timer = setTimeout(() => { void writeFile(path.join(dir, 'heartbeat'), 'alive'); }, 50);
    const result = await hunt({ targetDir: dir, runs: 1, logFile });
    clearTimeout(timer);
    assert.equal(result.stable[0].test, 'slow');
    assert.match(await readFile(logFile, 'utf8'), /^\d{4}-.* run=1 exit=0\n$/);
  } finally {
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
    await rm(dir, { recursive: true, force: true });
  }
});

test('hunt removes tokens from test runners while preserving unrelated environment', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hunter-env-'));
  const keys = ['GITHUB_TOKEN', 'SONAR_TOKEN', 'HUNTER_ENV_MARKER', 'NODE_TEST_CONTEXT'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  process.env.GITHUB_TOKEN = 'fake-github-token';
  process.env.SONAR_TOKEN = 'fake-sonar-token';
  process.env.HUNTER_ENV_MARKER = 'preserved';
  delete process.env.NODE_TEST_CONTEXT;
  await writeFile(path.join(dir, 'env.test.cjs'), `
    const test = require('node:test');
    const fs = require('node:fs');
    test('environment', () => fs.writeFileSync('env.json', JSON.stringify({
      github: Object.hasOwn(process.env, 'GITHUB_TOKEN'),
      sonar: Object.hasOwn(process.env, 'SONAR_TOKEN'),
      marker: process.env.HUNTER_ENV_MARKER
    })));
  `);
  await hunt({ targetDir: dir, runs: 1, logFile: path.join(dir, 'run.log') });
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'env.json'), 'utf8')),
    { github: false, sonar: false, marker: 'preserved' });
});

test('retains captured failure details for diagnosis', () => {
  const output = JSON.stringify({ type: 'test:fail', data: { name: 'race', file: 'a.js',
    details: { type: 'test', error: { cause: { actual: 'second', expected: 'first' } } } } });
  const [result] = parseResults(output);
  assert.deepEqual(JSON.parse(result.failureOutput), { cause: { actual: 'second', expected: 'first' } });
});

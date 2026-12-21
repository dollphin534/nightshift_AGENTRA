import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResults } from '../src/hunter.js';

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

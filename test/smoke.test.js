import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('smoke test passes', () => {
  assert.ok(true);
});

test('both crew entry points log errors and exit nonzero', () => {
  for (const file of ['src/index.js', 'src/workflow.js']) {
    const result = spawnSync(process.execPath, [file], { encoding: 'utf8',
      env: { ...process.env, MAX_HOURS: '-1', OMEGA_MODEL: '' } });
    assert.equal(result.status, 1, `${file}: ${result.stderr}`);
    assert.match(result.stderr, /MAX_HOURS/);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeExampleTest, originalExampleTest } from './target-fixture.js';

test('target fixture supports both original and fixed checkout without accepting ambiguous input', async () => {
  const original = await originalExampleTest();
  const oldLine = 'const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];';
  const newLine = 'const operations = [setup, check];';
  const fixed = original.replace(oldLine, newLine);
  assert.notEqual(fixed, original);
  assert.equal(normalizeExampleTest(original), original);
  assert.equal(normalizeExampleTest(fixed), original);
  assert.throws(() => normalizeExampleTest(`${original}\n${newLine}`), /unexpected/);
  assert.throws(() => normalizeExampleTest(original.replace(oldLine, '')), /unexpected/);
});

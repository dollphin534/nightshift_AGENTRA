import test from 'node:test';
import assert from 'node:assert/strict';
import { add, delay, normalize, sharedState, unique } from '../src/helpers.js';

// Flaky: two asynchronous tasks race, so either one can finish first.
test('the first task wins the race', async () => {
  const first = delay(Math.random() < 0.5 ? 1 : 20, 'first');
  const second = delay(10, 'second');
  const winner = await Promise.race([first, second]);
  if (Math.random() < 0.5) sharedState.items.push('leftover');
  await Promise.all([first, second]);
  assert.equal(winner, 'first');
});

// Flaky: the preceding test sometimes leaves data in shared state.
test('shared state starts empty', () => {
  assert.deepEqual(sharedState.items, []);
});

// Flaky: the assertion depends directly on a random value.
test('random value is in the upper half', () => {
  assert.ok(Math.random() >= 0.5);
});

// Flaky: the assertion depends on the current clock, which changes on every run.
test('clock is in an even-numbered second', () => {
  assert.equal(Math.floor(Date.now() / 1000) % 2, 0);
});

// Flaky: these operations are registered in a random order, but the check assumes setup ran first.
test('setup precedes the order-dependent check', async (t) => {
  let initialized = false;
  const setup = () => { initialized = true; };
  const check = () => { assert.equal(initialized, true); };
  const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];
  for (const operation of operations) {
    await t.test(operation === setup ? 'setup' : 'check', operation);
  }
});

test('adds numbers', () => {
  assert.equal(add(2, 3), 5);
});

test('normalizes text', () => {
  assert.equal(normalize('  Hello  '), 'hello');
});

test('removes duplicate values', () => {
  assert.deepEqual(unique([1, 2, 1]), [1, 2]);
});

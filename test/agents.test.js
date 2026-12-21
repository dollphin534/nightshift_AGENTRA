import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgents } from '../src/agents.js';

test('agents use offline stubs when no model is configured', async () => {
  const agents = createAgents({ model: '' });
  assert.match((await agents.diagnose({ test: 'x', file: 'x.js' })).notes, /stub/);
  assert.equal((await agents.review({ test: 'x', diff: '' })).ok, false);
});

test('agents provide evidence to the model and fail closed on unsafe diffs', async () => {
  const prompts = [];
  const agents = createAgents({ model: 'example', ask: async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? 'Timing race.' : '{"verdict":"approve","reason":"Looks safe."}';
  } });
  const diagnosis = await agents.diagnose({ test: 'race', file: 'race.js', contents: 'source', failureOutput: 'failed' });
  assert.equal(diagnosis.notes, 'Timing race.');
  assert.match(prompts[0], /source.*failed/);
  for (const diff of ['', '-assert.ok(x)', '+test.skip("x")', '+retry(3)', '+setTimeout(fn, 9000)']) {
    assert.equal((await agents.review({ test: 'race', diff })).verdict, 'reject');
  }
  assert.equal((await agents.review({ test: 'race', diff: '+const x = 1;' })).verdict, 'approve');
});

test('review rejects malformed model responses', async () => {
  const agents = createAgents({ model: 'example', ask: async () => 'not JSON' });
  await assert.rejects(agents.review({ test: 'x', diff: '+const x = 1;' }), /invalid JSON/);
});

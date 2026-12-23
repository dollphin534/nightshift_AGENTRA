import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateSetupOrderPreflight } from '../src/oracle.js';
import { originalExampleTest } from './target-fixture.js';

const names = ['package.json', 'src/helpers.js', 'test/example.test.js'];
const selected = { test: 'setup precedes the order-dependent check', file: 'test/example.test.js' };
const oldLine = 'const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];';
const newLine = 'const operations = [setup, check];';

async function fixture() {
  const original = await Promise.all(names.map(async (name) => ({
    path: name, type: 'file', executable: false,
    data: name === selected.file ? Buffer.from(await originalExampleTest()) : await readFile(new URL(`../target/${name}`, import.meta.url)),
  })));
  const candidate = original.map((item) => ({ ...item, data: Buffer.from(item.data) }));
  const index = names.indexOf(selected.file);
  const text = candidate[index].data.toString('utf8');
  assert.equal(text.split(oldLine).length, 2);
  candidate[index].data = Buffer.from(text.replace(oldLine, newLine));
  const dirs = [{ path: 'src', type: 'directory' }, { path: 'test', type: 'directory' }];
  return { ...selected, original: [...original, ...dirs], candidate: [...candidate, ...dirs] };
}

function reject(options) {
  assert.throws(() => validateSetupOrderPreflight(options), /Oracle .*does not match/);
}

test('preflight accepts only the canonical setup-order replacement', async () => {
  const input = await fixture();
  assert.equal(validateSetupOrderPreflight(input), undefined);
  reject({ ...input, test: 'check' });
  reject({ ...input, file: './test/example.test.js' });
  reject({ ...input, original: input.candidate });
  reject({ ...input, candidate: input.original });
});

test('preflight rejects extra, missing, duplicate, unsafe, or altered entries', async () => {
  const input = await fixture();
  reject({ ...input, candidate: [...input.candidate, { path: 'test/forged.js', type: 'file', executable: false, data: Buffer.alloc(0) }] });
  reject({ ...input, candidate: input.candidate.slice(1) });
  reject({ ...input, candidate: [input.candidate[0], input.candidate[0], ...input.candidate.slice(2)] });
  reject({ ...input, candidate: [...input.candidate, { path: 'empty', type: 'directory' }] });
  for (const patch of [{ path: '../package.json' }, { type: 'symlink' }, { executable: true }, { data: 'not a buffer' }]) {
    reject({ ...input, candidate: [{ ...input.candidate[0], ...patch }, ...input.candidate.slice(1)] });
  }
  for (const i of [0, 1, 2]) {
    const candidate = input.candidate.map((record, j) => j === i ? { ...record, data: Buffer.concat([record.data, Buffer.from('\n')]) } : record);
    reject({ ...input, candidate });
  }
  const original = input.original.map((record, i) => i === 1 ? { ...record, data: Buffer.from('forged helper') } : record);
  reject({ ...input, original });
});

test('preflight rejects skips, forged results and altered assertions', async () => {
  const input = await fixture();
  const index = names.indexOf(selected.file);
  const text = input.candidate[index].data.toString('utf8');
  for (const forged of [
    text.replace("test('setup precedes", "test.skip('setup precedes"),
    text.replace('assert.equal(initialized, true);', 'assert.equal(true, true);'),
    `${text}\nconsole.log('{"type":"test:pass"}');\n`,
  ]) {
    const candidate = input.candidate.map((record, i) => i === index ? { ...record, data: Buffer.from(forged) } : record);
    reject({ ...input, candidate });
  }
});

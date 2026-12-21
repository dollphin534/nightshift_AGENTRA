import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { proveFix } from '../src/proof.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
}

test('proof runs the selected test in a temporary worktree and cleans up', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-test-'));
  const repo = path.join(root, 'repo');
  const target = path.join(repo, 'target');
  await mkdir(path.join(target, 'test'), { recursive: true });
  git(repo, 'init', '-q');
  await writeFile(path.join(target, 'test', 'example.test.cjs'), `
const test = require('node:test');
const fs = require('node:fs');
test('chosen [1]', () => fs.appendFileSync(process.env.PROOF_MARKER, 'x'));
test('other', () => { throw Error('wrong test'); });
test('broken', () => { throw Error('failed'); });
test.skip('skipped', () => {});
`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  git(repo, 'branch', 'candidate');
  const previousTarget = process.env.TARGET_DIR;
  const previousMarker = process.env.PROOF_MARKER;
  process.env.TARGET_DIR = target;
  process.env.PROOF_MARKER = path.join(root, 'marker');
  t.after(async () => {
    if (previousTarget === undefined) delete process.env.TARGET_DIR; else process.env.TARGET_DIR = previousTarget;
    if (previousMarker === undefined) delete process.env.PROOF_MARKER; else process.env.PROOF_MARKER = previousMarker;
    await rm(root, { recursive: true, force: true });
  });
  const file = path.join(target, 'test', 'example.test.cjs');
  await writeFile(file, 'dirty caller content');
  assert.deepEqual(await proveFix({ test: { test: 'chosen [1]', file }, branch: 'candidate', runs: 2 }), { runs: 2, failures: 0 });
  assert.equal(await readFile(path.join(root, 'marker'), 'utf8'), 'xx');
  assert.deepEqual(await proveFix({ test: { test: 'chosen [1]', file }, branch: 'candidate' }), { runs: 20, failures: 0 });
  assert.equal(await readFile(file, 'utf8'), 'dirty caller content');
  assert.deepEqual(await proveFix({ test: { test: 'broken', file }, branch: 'candidate', runs: 2 }), { runs: 2, failures: 2 });
  await assert.rejects(proveFix({ test: { test: 'skipped', file }, branch: 'candidate', runs: 1 }), /No result/);
  await assert.rejects(proveFix({ test: 'broken', branch: 'missing', runs: 1 }), /Could not create/);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((s) => s.startsWith('worktree ')).length, 1);
});

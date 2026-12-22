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

test('proof removes tokens from Git and test runners while preserving unrelated environment', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-env-'));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  await mkdir(repo); await mkdir(bin);
  t.after(() => rm(root, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  await writeFile(path.join(repo, 'env.test.cjs'), `
    const test = require('node:test');
    const fs = require('node:fs');
    test('environment', () => fs.writeFileSync(process.env.ENV_RUNNER_RECORD, JSON.stringify({
      github: Object.hasOwn(process.env, 'GITHUB_TOKEN'),
      sonar: Object.hasOwn(process.env, 'SONAR_TOKEN'), marker: process.env.ENV_UNRELATED
    })));
  `);
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'fixture'); git(repo, 'branch', 'candidate');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s %s %s %s\\n' "\${GITHUB_TOKEN+x}" "\${SONAR_TOKEN+x}" "$ENV_UNRELATED" "$1" >> "$ENV_GIT_RECORD"\nexec "$REAL_GIT" "$@"\n`, { mode: 0o700 });
  const values = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, TARGET_DIR: repo, REAL_GIT: realGit,
    GITHUB_TOKEN: 'fake-github-token', SONAR_TOKEN: 'fake-sonar-token', ENV_UNRELATED: 'preserved',
    ENV_GIT_RECORD: path.join(root, 'git.log'), ENV_RUNNER_RECORD: path.join(root, 'runner.json') };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => { for (const key of Object.keys(values)) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  } });
  Object.assign(process.env, values);
  assert.deepEqual(await proveFix({ test: 'environment', branch: 'candidate', runs: 1 }), { runs: 1, failures: 0 });
  assert.deepEqual(JSON.parse(await readFile(values.ENV_RUNNER_RECORD, 'utf8')),
    { github: false, sonar: false, marker: 'preserved' });
  const lines = (await readFile(values.ENV_GIT_RECORD, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 3, 'rev-parse, worktree add and worktree remove must be observed');
  for (const line of lines) assert.match(line, /^  preserved (?:rev-parse|worktree)$/);
});

test('proof preserves both a test failure and a cleanup failure', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-cleanup-'));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  await mkdir(repo);
  await mkdir(bin);
  git(repo, 'init', '-q');
  await writeFile(path.join(repo, 'fixture.test.cjs'), "require('node:test')('existing', () => {});\n");
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture');
  git(repo, 'branch', 'candidate');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then echo cleanup-failed >&2; exit 1; fi\nexec "$REAL_GIT" "$@"\n`, { mode: 0o700 });
  const previous = { PATH: process.env.PATH, TARGET_DIR: process.env.TARGET_DIR, REAL_GIT: process.env.REAL_GIT };
  process.env.PATH = `${bin}${path.delimiter}${previous.PATH}`;
  process.env.TARGET_DIR = repo;
  process.env.REAL_GIT = realGit;
  t.after(async () => {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  await assert.rejects(proveFix({ test: 'missing', branch: 'candidate', runs: 1 }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /No result for test/);
    assert.match(error.errors[1].message, /cleanup-failed/);
    return true;
  });
  await assert.rejects(proveFix({ test: 'existing', branch: 'candidate', runs: 1 }), /cleanup-failed/);
});

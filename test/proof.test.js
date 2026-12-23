import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { proveFix } from '../src/proof.js';
import { originalExampleTest } from './target-fixture.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
}

test('proof refuses unsupported tests without an authenticated oracle', async () => {
  await assert.rejects(proveFix({ test: 'anything', branch: 'candidate', runs: 1 }), /no authenticated oracle/);
});

test('the protected oracle rejects an altered base before starting Docker', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-oracle-base-'));
  const repo = path.join(root, 'repo');
  const target = path.join(repo, 'target');
  await mkdir(path.join(target, 'src'), { recursive: true });
  await mkdir(path.join(target, 'test'), { recursive: true });
  const previous = process.env.TARGET_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.TARGET_DIR; else process.env.TARGET_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  git(repo, 'init', '-q');
  for (const name of ['package.json', 'src/helpers.js', 'test/example.test.js']) {
    const data = name === 'test/example.test.js' ? await originalExampleTest() : await readFile(new URL(`../target/${name}`, import.meta.url), 'utf8');
    await writeFile(path.join(target, name), name === 'src/helpers.js' ? `${data}\n` : data);
  }
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'altered base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-qb', 'candidate');
  git(repo, 'commit', '--allow-empty', '-qm', 'candidate');
  git(repo, 'checkout', '-q', '--detach', base);
  process.env.TARGET_DIR = target;
  await assert.rejects(proveFix({ test: { test: 'setup precedes the order-dependent check',
    file: path.join(target, 'test', 'example.test.js') }, branch: 'candidate', runs: 1 }), /Oracle snapshot does not match/);
});

test('the oracle checks out the validated commit even if its branch moves', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-oracle-ref-'));
  const repo = path.join(root, 'repo');
  const target = path.join(repo, 'target');
  const bin = path.join(root, 'bin');
  await mkdir(path.join(target, 'src'), { recursive: true });
  await mkdir(path.join(target, 'test'), { recursive: true });
  await mkdir(bin);
  const keys = ['TARGET_DIR', 'PATH', 'NIGHTSHIFT_DOCKER_BIN', 'ORACLE_REAL_GIT', 'ORACLE_REPO', 'ORACLE_REPLACEMENT'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  git(repo, 'init', '-q');
  for (const name of ['package.json', 'src/helpers.js', 'test/example.test.js']) {
    await writeFile(path.join(target, name), name === 'test/example.test.js' ? await originalExampleTest() : await readFile(new URL(`../target/${name}`, import.meta.url)));
  }
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-qb', 'candidate');
  const file = path.join(target, 'test', 'example.test.js');
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];', 'const operations = [setup, check];'));
  git(repo, 'commit', '-qam', 'valid candidate');
  const candidate = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '--detach', base);
  git(repo, 'checkout', '-qb', 'other');
  await writeFile(file, `${original}\n// altered candidate\n`);
  git(repo, 'commit', '-qam', 'altered candidate');
  const replacement = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '--detach', base);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(path.join(bin, 'git'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'worktree' && args[1] === 'add') {
  const move = spawnSync(process.env.ORACLE_REAL_GIT, ['-C', process.env.ORACLE_REPO, 'update-ref', 'refs/heads/candidate', process.env.ORACLE_REPLACEMENT]);
  if (move.status !== 0) process.exit(1);
}
const result = spawnSync(process.env.ORACLE_REAL_GIT, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const docker = path.join(bin, 'docker');
  await writeFile(docker, `#!${process.execPath}
if (process.argv[2] === 'rm') process.exit(0);
for (const name of ['setup', 'check', 'setup precedes the order-dependent check']) {
  console.log(JSON.stringify({ type: 'test:pass', data: { name, file: '/workspace/test/example.test.js' } }));
}
`, { mode: 0o700 });
  Object.assign(process.env, { TARGET_DIR: target, PATH: `${bin}${path.delimiter}${previous.PATH}`,
    NIGHTSHIFT_DOCKER_BIN: docker, ORACLE_REAL_GIT: realGit, ORACLE_REPO: repo, ORACLE_REPLACEMENT: replacement });
  assert.deepEqual(await proveFix({ test: { test: 'setup precedes the order-dependent check', file }, branch: 'candidate', runs: 1 }),
    { runs: 1, failures: 0 });
  assert.notEqual(candidate, replacement);
  assert.equal(git(repo, 'rev-parse', 'candidate'), replacement);
});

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
  process.env.TARGET_DIR = target;
  t.after(async () => {
    if (previousTarget === undefined) delete process.env.TARGET_DIR; else process.env.TARGET_DIR = previousTarget;
    await rm(root, { recursive: true, force: true });
  });
  const file = path.join(target, 'test', 'example.test.cjs');
  await writeFile(file, 'dirty caller content');
  const calls = [];
  const runner = async (options) => {
    calls.push(options);
    assert.notEqual(options.target, target);
    assert.equal(await readFile(options.testFile, 'utf8').then((s) => s.includes("test('chosen [1]'")), true);
    const name = options.testName === 'chosen \\[1\\]' ? 'chosen [1]' : options.testName;
    const failed = name === 'broken';
    return { status: failed ? 1 : 0, signal: null, stderr: '', stdout: name === 'skipped' ? '' :
      JSON.stringify({ type: failed ? 'test:fail' : 'test:pass', data: { name } }) };
  };
  assert.deepEqual(await proveFix({ test: { test: 'chosen [1]', file }, branch: 'candidate', runs: 2 }, runner), { runs: 2, failures: 0 });
  assert.deepEqual(calls.map((call) => call.runIndex), [1, 2]);
  const literalName = 'literal .*+?^${}()|[]\\\\';
  await proveFix({ test: literalName, branch: 'candidate', runs: 1 }, async ({ testName }) => {
    const regex = new RegExp(testName);
    assert.ok(regex.test(literalName));
    assert.equal(regex.test('literal unexpected'), false);
    return { status: 0, signal: null, stderr: '', stdout: JSON.stringify({ type: 'test:pass', data: { name: literalName } }) };
  });
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.testName, 'chosen \\[1\\]');
    assert.equal(call.testFile, path.join(call.target, 'test', 'example.test.cjs'));
  }
  assert.deepEqual(await proveFix({ test: { test: 'chosen [1]', file }, branch: 'candidate' }, runner), { runs: 20, failures: 0 });
  assert.equal(await readFile(file, 'utf8'), 'dirty caller content');
  assert.deepEqual(await proveFix({ test: { test: 'broken', file }, branch: 'candidate', runs: 2 }, runner), { runs: 2, failures: 2 });
  await assert.rejects(proveFix({ test: { test: 'skipped', file }, branch: 'candidate', runs: 1 }, runner), /No result/);
  await assert.rejects(proveFix({ test: 'broken', branch: 'missing', runs: 1 }, runner), /Could not create/);
  await assert.rejects(proveFix({ test: 'broken', branch: 'candidate', runs: 1 }, async () => { throw new Error('container unavailable'); }), /container unavailable/);
  await assert.rejects(proveFix({ test: 'broken', branch: 'candidate', runs: 1 }, async () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' })), /SIGKILL/);
  await assert.rejects(proveFix({ test: 'broken', branch: 'candidate', runs: 1 }, async () => ({ status: 1, signal: null, stderr: '',
    stdout: JSON.stringify({ type: 'test:pass', data: { name: 'broken' } }) })), /failed outside selected test/);
  await assert.rejects(proveFix({ test: { test: 'chosen', file: path.join(root, 'outside.test.js') }, branch: 'candidate', runs: 1 }, runner), /inside TARGET_DIR/);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((s) => s.startsWith('worktree ')).length, 1);
});

test('proof removes tokens from Git while preserving unrelated environment', async (t) => {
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
  assert.deepEqual(await proveFix({ test: 'environment', branch: 'candidate', runs: 1 }, async ({ target, testName, testFile, runIndex }) => {
    assert.notEqual(target, repo);
    assert.equal(testName, 'environment');
    assert.equal(testFile, undefined);
    assert.equal(runIndex, 1);
    return { status: 0, signal: null, stderr: '', stdout: JSON.stringify({ type: 'test:pass', data: { name: testName } }) };
  }), { runs: 1, failures: 0 });
  const lines = (await readFile(values.ENV_GIT_RECORD, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 4, 'rev-parse, filter check, worktree add and worktree remove must be observed');
  for (const line of lines) assert.match(line, /^  preserved (?:rev-parse|config|worktree)$/);
});

test('proof blocks host checkout hooks and refuses configured local filters', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-hooks-'));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  t.after(() => rm(root, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  await writeFile(path.join(repo, 'fixture.test.cjs'), "require('node:test')('safe', () => {});\n");
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'fixture'); git(repo, 'branch', 'candidate');
  const hooks = path.join(root, 'hooks');
  const marker = path.join(root, 'hook-ran');
  await mkdir(hooks);
  await writeFile(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(path.join(hooks, 'post-checkout'), 0o755);
  git(repo, 'config', 'core.hooksPath', hooks);
  const oldTarget = process.env.TARGET_DIR;
  process.env.TARGET_DIR = repo;
  t.after(() => { if (oldTarget === undefined) delete process.env.TARGET_DIR; else process.env.TARGET_DIR = oldTarget; });
  const runner = async () => ({ status: 0, signal: null, stderr: '',
    stdout: JSON.stringify({ type: 'test:pass', data: { name: 'safe' } }) });
  assert.deepEqual(await proveFix({ test: 'safe', branch: 'candidate', runs: 1 }, runner), { runs: 1, failures: 0 });
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  git(repo, 'config', 'filter.example.smudge', 'cat');
  await assert.rejects(proveFix({ test: 'safe', branch: 'candidate', runs: 1 }, runner), /without local Git filters/);
  git(repo, 'config', '--unset', 'filter.example.smudge');
  const included = path.join(root, 'included.gitconfig');
  await writeFile(included, '[filter "included"]\n\tsmudge = cat\n');
  git(repo, 'config', 'include.path', included);
  await assert.rejects(proveFix({ test: 'safe', branch: 'candidate', runs: 1 }, runner), /without local Git filters/);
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
  const runner = async ({ testName }) => ({ status: 0, signal: null, stderr: '', stdout: testName === 'existing' ?
    JSON.stringify({ type: 'test:pass', data: { name: testName } }) : '' });
  await assert.rejects(proveFix({ test: 'missing', branch: 'candidate', runs: 1 }, runner), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /No result for test/);
    assert.match(error.errors[1].message, /cleanup-failed/);
    return true;
  });
  await assert.rejects(proveFix({ test: 'existing', branch: 'candidate', runs: 1 }, runner), /cleanup-failed/);
});

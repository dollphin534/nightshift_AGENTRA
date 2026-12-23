import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { originalExampleTest } from './target-fixture.js';
import { runFixer } from '../src/fixer.js';
import { guardFix } from '../src/guard.js';
import { validateSetupOrderPreflight } from '../src/oracle.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fixer-test-'));
  const repo = path.join(dir, 'repo');
  const target = path.join(repo, 'target');
  const runsDir = path.join(dir, 'runs');
  await mkdir(target, { recursive: true });
  git(repo, 'init', '-q');
  await writeFile(path.join(target, 'race.test.js'), 'original\n');
  await writeFile(path.join(repo, 'outside.txt'), 'outside\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const bin = path.join(dir, 'fake-tirion');
  await writeFile(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify({cwd:process.cwd(), args:process.argv.slice(2), github: 'GITHUB_TOKEN' in process.env, sonar: 'SONAR_TOKEN' in process.env, home: process.env.HOME}));
if (process.env.FAKE_FAIL) { console.error('fake failure fake-github-token-9281 fake-sonar-token-9281'); process.exit(7); }
if (process.env.FAKE_HANG) { setInterval(() => {}, 1000); return; }
if (process.env.FAKE_PATCH) { process.stdout.write(Buffer.from(process.env.FAKE_PATCH, 'base64')); return; }
process.stdout.write(process.env.FAKE_OUTSIDE ? 'diff --git a/outside.txt b/outside.txt\\n--- a/outside.txt\\n+++ b/outside.txt\\n@@ -1 +1 @@\\n-outside\\n+outside changed\\n' : 'diff --git a/target/race.test.js b/target/race.test.js\\n--- a/target/race.test.js\\n+++ b/target/race.test.js\\n@@ -1 +1 @@\\n-original\\n+fixed\\ndiff --git a/target/fresh.js b/target/fresh.js\\nnew file mode 100644\\n--- /dev/null\\n+++ b/target/fresh.js\\n@@ -0,0 +1 @@\\n+new file\\n');
`);
  await chmod(bin, 0o755);
  const env = { TIRION_BIN: process.env.TIRION_BIN, FAKE_LOG: process.env.FAKE_LOG, FAKE_FAIL: process.env.FAKE_FAIL, FAKE_HANG: process.env.FAKE_HANG, FAKE_OUTSIDE: process.env.FAKE_OUTSIDE, FAKE_PATCH: process.env.FAKE_PATCH,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN, SONAR_TOKEN: process.env.SONAR_TOKEN };
  process.env.GITHUB_TOKEN = 'fake-github-token-9281';
  process.env.SONAR_TOKEN = 'fake-sonar-token-9281';
  process.env.TIRION_BIN = bin;
  process.env.FAKE_LOG = path.join(dir, 'log');
  delete process.env.FAKE_FAIL;
  delete process.env.FAKE_HANG;
  delete process.env.FAKE_OUTSIDE;
  delete process.env.FAKE_PATCH;
  t.after(async () => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, repo, target, runsDir, options: { test: 'race', finding: { file: 'race.test.js' },
    diagnosis: { notes: 'timing race' }, attempt: 1, cycle: 1, runId: 'run', runsDir, targetDir: target } };
}

test('commits new and modified files on an isolated branch and recovers after commit', async (t) => {
  const f = await fixture(t);
  const head = git(f.repo, 'rev-parse', 'HEAD');
  const result = await runFixer(f.options);
  assert.equal(result.ok, true, result.notes);
  assert.equal(result.test, 'race');
  assert.equal(git(f.repo, 'rev-parse', `${result.branch}^`), head);
  assert.equal(git(f.repo, 'show', `${result.branch}:target/fresh.js`), 'new file');
  assert.equal(await readFile(path.join(f.target, 'race.test.js'), 'utf8'), 'original\n');
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
  assert.match(await readFile(result.diffPath, 'utf8'), /fresh\.js/);
  const call = JSON.parse(await readFile(process.env.FAKE_LOG, 'utf8'));
  assert.notEqual(call.cwd, f.target);
  assert.equal(call.github, false);
  assert.equal(call.sonar, false);
  assert.equal(call.home, process.env.HOME);
  assert.doesNotMatch(JSON.stringify(call.args), /fake-(?:github|sonar)-token-9281/);
  assert.deepEqual(call.args.slice(0, 1), ['--prompt']);
  assert.match(call.args[1], /timing race/);
  assert.match(call.args[1], /UNTRUSTED INPUT/);
  assert.match(call.args[1], /original/);
  assert.match(call.args[1], /plain git unified diff/);
  assert.deepEqual(call.args.slice(2), ['--deny-tool', '*', '--no-subagents', '--timeout', '300']);
  await rm(result.diffPath);
  process.env.FAKE_FAIL = '1';
  const recovered = await runFixer(f.options);
  assert.equal(recovered.ok, true, recovered.notes);
  assert.equal(recovered.branch, result.branch);
  assert.match(await readFile(recovered.diffPath, 'utf8'), /fresh\.js/);
});

test('setup-order prompt produces a guard- and oracle-compatible minimal patch', async (t) => {
  const f = await fixture(t);
  const names = ['package.json', 'src/helpers.js', 'test/example.test.js'];
  await mkdir(path.join(f.target, 'src'));
  await mkdir(path.join(f.target, 'test'));
  for (const name of names) {
    await writeFile(path.join(f.target, name), name === 'test/example.test.js'
      ? await originalExampleTest()
      : await readFile(new URL(`../target/${name}`, import.meta.url)));
  }
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'canonical target');
  const selected = { test: 'setup precedes the order-dependent check', file: 'test/example.test.js' };
  const header = 'diff --git a/target/test/example.test.js b/target/test/example.test.js\n' +
    '--- a/target/test/example.test.js\n+++ b/target/test/example.test.js\n';
  const oldComment = '// Flaky: these operations are registered in a random order, but the check assumes setup ran first.';
  const oldLine = '  const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];';
  const newLine = '  const operations = [setup, check];';
  const patch = (changeComment) => header + '@@ -27,12 +27,12 @@\n' +
    "   assert.equal(Math.floor(Date.now() / 1000) % 2, 0);\n });\n \n" +
    (changeComment ? `-${oldComment}\n+// Run setup before the check that depends on it.\n` : ` ${oldComment}\n`) +
    " test('setup precedes the order-dependent check', async (t) => {\n" +
    '   let initialized = false;\n   const setup = () => { initialized = true; };\n' +
    '   const check = () => { assert.equal(initialized, true); };\n' +
    `-${oldLine}\n+${newLine}\n` +
    "   for (const operation of operations) {\n     await t.test(operation === setup ? 'setup' : 'check', operation);\n   }\n";
  const rejectedPatch = patch(true);
  const options = { ...f.options, test: selected.test, finding: { file: selected.file } };
  const dirs = [{ path: 'src', type: 'directory' }, { path: 'test', type: 'directory' }];
  const original = await Promise.all(names.map(async (name) => ({ path: name, type: 'file', executable: false,
    data: await readFile(path.join(f.target, name)) })));
  async function check(patch, attempt, accepted) {
    process.env.FAKE_PATCH = Buffer.from(patch).toString('base64');
    const fix = await runFixer({ ...options, attempt });
    assert.equal(fix.ok, true, fix.notes);
    const guard = await guardFix({ finding: options.finding, fix, targetDir: f.target });
    assert.equal(guard.ok, accepted, guard.notes);
    if (!accepted) assert.match(guard.notes, /Unrecognized removed test code/);
    const candidate = original.map((entry) => ({ ...entry, data: entry.path === selected.file
      ? execFileSync('git', ['-C', f.repo, 'show', `${fix.branch}:target/${entry.path}`]) : entry.data }));
    const validate = () => validateSetupOrderPreflight({ ...selected, original: [...original, ...dirs], candidate: [...candidate, ...dirs] });
    if (accepted) assert.doesNotThrow(validate); else assert.throws(validate, /Oracle snapshot does not match/);
    return JSON.parse(await readFile(process.env.FAKE_LOG, 'utf8')).args[1];
  }
  await check(rejectedPatch, 1, false);
  const prompt = await check(patch(false), 2, true);
  assert.match(prompt, /Keep every other byte unchanged/);
  assert.match(prompt, /Do not rewrite the adjacent comment/);
  assert.match(prompt, /only to that test/);
});

test('does not overwrite a colliding ref and separates attempts and runs', async (t) => {
  const f = await fixture(t);
  const first = await runFixer(f.options);
  assert.equal(first.ok, true, first.notes);
  const head = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'update-ref', `refs/heads/${first.branch}`, head);
  const second = await runFixer(f.options);
  assert.equal(second.ok, true, second.notes);
  assert.notEqual(second.branch, first.branch);
  assert.equal(git(f.repo, 'rev-parse', first.branch), head);
  process.env.FAKE_FAIL = '1';
  const recovered = await runFixer(f.options);
  assert.equal(recovered.ok, true, recovered.notes);
  assert.equal(recovered.branch, second.branch);
  delete process.env.FAKE_FAIL;
  const third = await runFixer({ ...f.options, attempt: 2 });
  assert.equal(third.ok, true, third.notes);
  assert.notEqual(third.branch, second.branch);
  const fourth = await runFixer({ ...f.options, runId: 'another' });
  assert.equal(fourth.ok, true, fourth.notes);
  assert.notEqual(fourth.branch, third.branch);
});

test('fixer excludes OAuth and credential files from model context', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.target, 'oauth.json'), '{"access_token":"synthetic-oauth-canary"}\n');
  await writeFile(path.join(f.target, 'credentials.json'), '{"key":"synthetic-credential-canary"}\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'fixture credentials');
  const result = await runFixer(f.options);
  assert.equal(result.ok, true, result.notes);
  const call = await readFile(process.env.FAKE_LOG, 'utf8');
  assert.doesNotMatch(call, /synthetic-oauth-canary|synthetic-credential-canary/);
});

test('fixer refuses other known environment secrets in model context', async (t) => {
  const f = await fixture(t);
  const previous = process.env.OMEGA_ACCESS_TOKEN;
  process.env.OMEGA_ACCESS_TOKEN = 'synthetic-omega-secret-93261';
  t.after(() => { if (previous === undefined) delete process.env.OMEGA_ACCESS_TOKEN; else process.env.OMEGA_ACCESS_TOKEN = previous; });
  await writeFile(path.join(f.target, 'ordinary.js'), 'synthetic-omega-secret-93261\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'synthetic fixture');
  const result = await runFixer(f.options);
  assert.equal(result.ok, false);
  assert.match(result.notes, /Sensitive data/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-omega-secret-93261/);
  await assert.rejects(readFile(process.env.FAKE_LOG), { code: 'ENOENT' });
});

test('fixer blocks host checkout hooks and refuses configured local filters', async (t) => {
  const f = await fixture(t);
  const hooks = path.join(f.dir, 'hooks');
  const marker = path.join(f.dir, 'hook-ran');
  await mkdir(hooks);
  await writeFile(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(path.join(hooks, 'post-checkout'), 0o755);
  git(f.repo, 'config', 'core.hooksPath', hooks);
  const result = await runFixer(f.options);
  assert.equal(result.ok, true, result.notes);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  git(f.repo, 'config', 'filter.example.smudge', 'cat');
  const refused = await runFixer({ ...f.options, attempt: 2 });
  assert.equal(refused.ok, false);
  assert.match(refused.notes, /without local Git filters/);
});

test('out-of-target changes remain in the committed diff and are rejected by the guard', async (t) => {
  const f = await fixture(t);
  process.env.FAKE_OUTSIDE = '1';
  const fix = await runFixer(f.options);
  assert.equal(fix.ok, true, fix.notes);
  assert.match(await readFile(fix.diffPath, 'utf8'), /outside\.txt/);
  const guard = await guardFix({ finding: f.options.finding, fix, targetDir: f.target });
  assert.equal(guard.ok, false);
  assert.match(guard.notes, /outside TARGET_DIR/);
  assert.equal(await readFile(path.join(f.repo, 'outside.txt'), 'utf8'), 'outside\n');
});

test('rejects malformed, credential-bearing, binary and traversal patches without executing candidate code', async (t) => {
  const f = await fixture(t);
  const patches = [
    'not a patch\n',
    'diff --git a/target/race.test.js b/target/race.test.js\n--- a/target/race.test.js\n+++ b/target/race.test.js\n@@ -1 +1 @@\n-original\n+fake-github-token-9281\n',
    'diff --git a/target/race.test.js b/target/race.test.js\n--- a/target/race.test.js\n+++ b/target/race.test.js\n@@ -1 +1 @@\n-original\n+const password = "example-super-secret"\n',
    'diff --git a/target/race.test.js b/target/race.test.js\nGIT binary patch\n@@ -1 +1 @@\n',
    'diff --git a/../../escape b/../../escape\n--- a/../../escape\n+++ b/../../escape\n@@ -1 +1 @@\n-original\n+bad\n',
    'diff --git a/target/race.test.js b/target/race.test.js\n--- a/target/race.test.js\n+++ b/target/race.test.js\n@@ -1 +1 @@\n-wrong\n+bad\n',
  ];
  for (const [attempt, patch] of patches.entries()) {
    process.env.FAKE_PATCH = Buffer.from(patch).toString('base64');
    const result = await runFixer({ ...f.options, attempt: attempt + 20 });
    assert.equal(result.ok, false, `patch case ${attempt}: ${result.notes}`);
    assert.doesNotMatch(JSON.stringify(result), /fake-github-token-9281|example-super-secret/);
  }
  assert.equal(await readFile(path.join(f.target, 'race.test.js'), 'utf8'), 'original\n');
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
});

test('validates absolute paths and symlink escapes; reports subprocess failures', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.repo, 'outside.txt');
  await symlink(outside, path.join(f.target, 'escape'));
  for (const file of [outside, '../outside.txt', 'escape']) {
    const result = await runFixer({ ...f.options, finding: { file } });
    assert.equal(result.ok, false);
    assert.match(result.notes, /inside the target/);
  }
  const secretPrompt = await runFixer({ ...f.options, diagnosis: { notes: 'fake-github-token-9281' } });
  assert.equal(secretPrompt.ok, false);
  assert.match(secretPrompt.notes, /credentials detected/);
  assert.doesNotMatch(JSON.stringify(secretPrompt), /fake-github-token-9281/);
  const invalidRuns = await runFixer({ ...f.options, runsDir: path.join(f.target, 'runs') });
  assert.equal(invalidRuns.ok, false);
  assert.match(invalidRuns.notes, /runsDir must be outside/);
  process.env.FAKE_FAIL = '1';
  const failed = await runFixer({ ...f.options, finding: { file: path.join(f.target, 'race.test.js') }, timeout: 12345 });
  assert.equal(failed.ok, false);
  assert.match(failed.notes, /fake failure/);
  assert.doesNotMatch(failed.notes, /fake-(?:github|sonar)-token-9281/);
  const call = JSON.parse(await readFile(process.env.FAKE_LOG, 'utf8'));
  assert.deepEqual(call.args.slice(2), ['--deny-tool', '*', '--no-subagents', '--timeout', '13']);
  delete process.env.FAKE_FAIL;
  process.env.FAKE_HANG = '1';
  const timedOut = await runFixer({ ...f.options, attempt: 9, timeout: 100 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.notes, /timed out|interrupted/i);
  assert.equal(git(f.repo, 'status', '--porcelain'), '?? target/escape');
});

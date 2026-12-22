import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runFixer } from '../src/fixer.js';
import { guardFix } from '../src/guard.js';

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
if (process.env.FAKE_OUTSIDE) fs.writeFileSync('../outside.txt', 'outside changed\\n');
fs.writeFileSync('race.test.js', 'fixed\\n');
fs.writeFileSync('fresh.js', 'new file\\n');
`);
  await chmod(bin, 0o755);
  const env = { TIRION_BIN: process.env.TIRION_BIN, FAKE_LOG: process.env.FAKE_LOG, FAKE_FAIL: process.env.FAKE_FAIL, FAKE_HANG: process.env.FAKE_HANG, FAKE_OUTSIDE: process.env.FAKE_OUTSIDE,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN, SONAR_TOKEN: process.env.SONAR_TOKEN };
  process.env.GITHUB_TOKEN = 'fake-github-token-9281';
  process.env.SONAR_TOKEN = 'fake-sonar-token-9281';
  process.env.TIRION_BIN = bin;
  process.env.FAKE_LOG = path.join(dir, 'log');
  delete process.env.FAKE_FAIL;
  delete process.env.FAKE_HANG;
  delete process.env.FAKE_OUTSIDE;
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
  assert.deepEqual(call.args.slice(2), ['--timeout', '300']);
  await rm(result.diffPath);
  process.env.FAKE_FAIL = '1';
  const recovered = await runFixer(f.options);
  assert.equal(recovered.ok, true, recovered.notes);
  assert.equal(recovered.branch, result.branch);
  assert.match(await readFile(recovered.diffPath, 'utf8'), /fresh\.js/);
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
  assert.deepEqual(call.args.slice(2), ['--timeout', '13']);
  delete process.env.FAKE_FAIL;
  process.env.FAKE_HANG = '1';
  const timedOut = await runFixer({ ...f.options, attempt: 9, timeout: 100 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.notes, /timed out|interrupted/i);
  assert.equal(git(f.repo, 'status', '--porcelain'), '?? target/escape');
});

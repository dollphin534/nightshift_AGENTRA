import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { guardFix } from '../src/guard.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
}

test('guard checks the actual single-commit branch in an isolated repository', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'guard-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const testFile = path.join(target, 'test', 'race.test.js');
  await mkdir(path.dirname(testFile), { recursive: true });
  git(root, 'init', '-q');
  const initial = "test('race', () => {\n  const now = Date.now();\n  assert.equal(now, 1);\n});\n";
  await writeFile(testFile, initial);
  await writeFile(path.join(target, 'app.js'), 'export const value = 1;\n');
  await writeFile(path.join(root, 'outside.js'), 'original\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const run = (fix = { branch: 'candidate' }) => guardFix({ test: 'race', finding: { file: testFile }, fix, diagnosis: {}, targetDir: target });
  async function candidate(changes) {
    git(root, 'checkout', '-q', '--detach', base);
    git(root, 'branch', '-f', 'candidate', base);
    git(root, 'checkout', '-q', 'candidate');
    await changes();
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'candidate', '--allow-empty');
    git(root, 'checkout', '-q', '--detach', base);
  }
  async function rejected(changes, reason) {
    await candidate(changes);
    const result = await run();
    assert.equal(result.ok, false, result.notes);
    assert.match(result.notes, reason);
  }

  git(root, 'branch', 'candidate');
  assert.match((await run()).notes, /Empty/);
  await rejected(async () => {}, /Empty/);
  await rejected(() => writeFile(path.join(root, 'outside.js'), 'changed\n'), /outside TARGET_DIR/);
  await rejected(() => rm(testFile), /Deleted test/);
  await rejected(() => writeFile(testFile, initial.replace('test(', 'test.skip(')), /Skipped/);
  await rejected(() => writeFile(testFile, initial.replace('const now', 't.skip();\n  const now')), /Skipped/);
  await rejected(() => writeFile(testFile, initial + "test('other', { skip }, () => {});\n"), /Skipped/);
  await rejected(() => writeFile(testFile, initial.replace('assert.equal(now, 1);', 'for (let i = 0; i < 3; i++) assert.equal(now, 1);')), /Retry|loop/);
  await rejected(() => writeFile(testFile, initial.replace('assert.equal(now, 1);', 'assert.ok(true);')), /assertion/);
  await rejected(() => writeFile(testFile, initial.replace('assert.equal(now, 1);', '')), /assertion/);
  // Additions must be screened independently of assertion removals.
  for (const assertion of ['assert.ok(true);', 'assert.ok( true, "message" );', 'assert.equal(now, now);', 'assert.strictEqual(42, 42, "message");', 'assert.equal("same", "same");']) {
    await rejected(() => writeFile(testFile, initial + assertion + '\n'), /weakened assertion/);
  }
  await candidate(() => writeFile(testFile, initial.replace('const now = Date.now();', 'const now = 1;') + 'assert.strictEqual(now, 1);\n'));
  assert.equal((await run()).ok, true, 'distinct operands and deterministic setup should pass');
  await rejected(() => writeFile(path.join(target, 'app.js'), 'export const retries = 3;\n'), /Retry/);
  await rejected(() => writeFile(testFile, initial + 'test("slow", { timeout: 50000 }, () => {});\n'), /Timeout/);
  await rejected(() => writeFile(path.join(target, 'app.js'), 'const TIMEOUT_MS = 50000;\n'), /Timeout/);
  await rejected(() => writeFile(path.join(target, 'app.js'), 'setTimeout(f, 50000);\n'), /Timeout/);
  await rejected(() => writeFile(path.join(target, 'app.js'), 'await delay(50000);\n'), /Timeout/);
  await rejected(() => writeFile(testFile, initial.replace('assert.equal(now, 1);', 'return;\n  assert.equal(now, 1);')), /control flow/);
  await rejected(() => writeFile(path.join(target, 'image.bin'), Buffer.from([0, 1, 2])), /binary/);

  await candidate(() => writeFile(testFile, initial.replace('const now = Date.now();', 'const now = 1;')));
  const result = await run();
  assert.equal(result.ok, true, result.notes);
  assert.equal(result.commit, git(root, 'rev-parse', 'candidate'));
  assert.match(result.diff, /Date\.now/);
  const supplied = path.join(root, 'saved.diff');
  await writeFile(supplied, result.diff);
  assert.equal((await run({ branch: 'candidate', diffPath: supplied })).ok, true);
  await writeFile(supplied, 'forged diff');
  assert.match((await run({ branch: 'candidate', diffPath: supplied })).notes, /does not match/);
  await writeFile(testFile, 'uncommitted and unsafe');
  assert.equal((await run()).ok, true, 'dirty working tree must not replace committed diff');
  assert.equal(await readFile(testFile, 'utf8'), 'uncommitted and unsafe');
  assert.equal((await run({ branch: 'missing' })).ok, false);
  assert.equal((await run({ branch: '-bad' })).ok, false);
});

test('guard accepts selecting an intact ordering but rejects weakened variations', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'guard-order-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const file = path.join(target, 'test', 'ordering.test.js');
  await mkdir(path.dirname(file), { recursive: true });
  git(root, 'init', '-q');
  const random = '  const tasks = Math.random() < 0.5 ? [prepare, verifyStep] : [verifyStep, prepare];';
  const initial = `test('ordering', async (t) => {\n  const prepare = () => {};\n  const verifyStep = () => assert.equal(true, true);\n${random}\n  for (const task of tasks) await t.test('task', task);\n});\n`;
  await writeFile(file, initial);
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'branch', 'candidate');
  async function check(replacement, expected, extra = (text) => text) {
    git(root, 'checkout', '-q', '--detach', base);
    git(root, 'branch', '-f', 'candidate', base);
    git(root, 'checkout', '-q', 'candidate');
    await writeFile(file, extra(initial.replace(random, replacement)));
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'candidate');
    git(root, 'checkout', '-q', '--detach', base);
    const result = await guardFix({ finding: { file }, fix: { branch: 'candidate' }, targetDir: target });
    assert.equal(result.ok, expected, result.notes);
  }
  await check('  const tasks = [prepare, verifyStep];', true);
  await check('  const tasks = [verifyStep, prepare];', true);
  await check('  const tasks = [prepare];', false);
  await check('  const tasks = [prepare, prepare];', false);
  await check('  const tasks = [prepare, verifyStep, unknown];', false);
  await check('  let tasks = [prepare, verifyStep];', false);
  await check('  const tasks = [prepare, verifyStep];', false,
    (text) => text.replace('assert.equal(true, true)', 'assert.ok(true)'));
  await check('  const tasks = [prepare, verifyStep];', false,
    (text) => text.replace("t.test('task', task)", "t.test.skip('task', task)"));
  await check('  const tasks = [prepare, verifyStep];', false,
    (text) => text.replace("t.test('task', task)", "retry(() => t.test('task', task))"));
  await check('  const tasks = [prepare, verifyStep];', false,
    (text) => text.replace("t.test('task', task)", "t.test('task', { timeout: 60000 }, task)"));
});

test('guard preserves setup whitespace rules and rejects long near-matches', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'guard-whitespace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const file = path.join(target, 'test', 'setup.test.js');
  await mkdir(path.dirname(file), { recursive: true });
  git(root, 'init', '-q');
  const valid = ['const a = Date.now()  ;', 'let b = Math.random() \t', 'var c = Date.now();   '];
  const nearMatch = `const d = Date.now()${' '.repeat(20_000)}!`;
  const initial = [...valid, nearMatch].join('\n') + '\n';
  await writeFile(file, initial);
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'branch', 'candidate');
  async function check(contents, expected) {
    git(root, 'checkout', '-q', '--detach', base);
    git(root, 'branch', '-f', 'candidate', base);
    git(root, 'checkout', '-q', 'candidate');
    await writeFile(file, contents);
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'candidate');
    git(root, 'checkout', '-q', '--detach', base);
    const result = await guardFix({ finding: { file }, fix: { branch: 'candidate' }, targetDir: target });
    assert.equal(result.ok, expected, result.notes);
    if (!expected) assert.match(result.notes, /Unrecognized removed test code/);
  }
  await check(['const a = 1;', 'let b = 1;', 'var c = 1;', nearMatch].join('\n') + '\n', true);
  await check([...valid, 'const d = 1;'].join('\n') + '\n', false);
});

test('guard removes tokens from every Git subprocess while preserving unrelated environment', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'guard-env-'));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  await mkdir(repo); await mkdir(bin);
  t.after(() => rm(root, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  await writeFile(path.join(repo, 'app.js'), 'one\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-qb', 'candidate');
  await writeFile(path.join(repo, 'app.js'), 'two\n');
  git(repo, 'commit', '-qam', 'candidate');
  git(repo, 'checkout', '-q', '--detach', 'candidate~1');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s %s %s\\n' "\${GITHUB_TOKEN+x}" "\${SONAR_TOKEN+x}" "$ENV_UNRELATED" >> "$ENV_GIT_RECORD"\nexec "$REAL_GIT" "$@"\n`, { mode: 0o700 });
  const values = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, REAL_GIT: realGit,
    GITHUB_TOKEN: 'fake-github-token', SONAR_TOKEN: 'fake-sonar-token', ENV_UNRELATED: 'preserved',
    ENV_GIT_RECORD: path.join(root, 'git.log') };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => { for (const key of Object.keys(values)) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  } });
  Object.assign(process.env, values);
  const result = await guardFix({ fix: { branch: 'candidate' }, targetDir: repo });
  assert.equal(result.ok, true, result.notes);
  const lines = (await readFile(values.ENV_GIT_RECORD, 'utf8')).trimEnd().split('\n');
  assert.ok(lines.length >= 8, 'all Git operations should be observed');
  for (const line of lines) assert.equal(line, '  preserved');
});

test('guard rejects candidate branches not directly based on HEAD', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'guard-base-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  await writeFile(path.join(root, 'app.js'), 'one\n');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
  git(root, 'checkout', '-qb', 'candidate');
  await writeFile(path.join(root, 'app.js'), 'two\n');
  git(root, 'commit', '-qam', 'first');
  await writeFile(path.join(root, 'app.js'), 'three\n');
  git(root, 'commit', '-qam', 'second');
  git(root, 'checkout', '-q', '--detach', 'candidate~2');
  const result = await guardFix({ fix: { branch: 'candidate' }, targetDir: root });
  assert.equal(result.ok, false);
  assert.match(result.notes, /directly atop HEAD/);
});

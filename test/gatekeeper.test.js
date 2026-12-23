import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gatekeeper } from '../src/gatekeeper.js';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const branch = `nightshift/fix-${'f'.repeat(64)}`;
const pr = (head = sha) => ({ number: 17, state: 'open', head: { ref: branch, sha: head,
  repo: { full_name: 'acme/repo' } }, base: { ref: 'main', repo: { full_name: 'acme/repo' } } });
const sonarEntry = (status = 'OK', revision = sha) => ({ key: '17', branch, base: 'main',
  commit: { sha: revision }, status: { qualityGateStatus: status } });

function fixture({ local = sha, remote = 'git@github.com:acme/repo.git', remoteHead = '', existing = true,
  sonar = () => [sonarEntry()], heads = [sha], createConflict = false } = {}) {
  const calls = [];
  let created = false;
  let headIndex = 0;
  let sonarIndex = 0;
  const git = async (args) => {
    calls.push(['git', ...args]);
    if (args[0] === 'rev-parse') return local;
    if (args[0] === 'remote') return remote;
    if (args[0] === 'ls-remote') return remoteHead;
    return '';
  };
  const fetch = async (url, init) => {
    calls.push(['http', String(url), init.method || 'GET', init]);
    let value;
    let status = 200;
    const parsed = new URL(url);
    if (parsed.hostname === 'sonarcloud.io') value = { pullRequests: sonar(sonarIndex++) };
    else if (parsed.pathname.endsWith('/pulls') && init.method === 'POST') {
      created = true;
      if (createConflict) { status = 422; value = {}; } else value = pr();
    } else if (parsed.pathname.endsWith('/pulls')) value = existing || created ? [pr()] : [];
    else value = pr(heads[Math.min(headIndex++, heads.length - 1)]);
    return { ok: status === 200, status, json: async () => value };
  };
  return { calls, args: { branch, commit: sha, owner: 'acme', repo: 'repo', base: 'main',
    githubToken: 'secret-github', sonarToken: 'secret-sonar', sonarProject: 'project',
    timeoutMs: 100, pollIntervalMs: 1, git, fetch } };
}

test('pushes immutable SHA without force, creates PR and verifies matching Sonar entry and final head', async () => {
  const f = fixture({ existing: false });
  const output = await gatekeeper(f.args);
  assert.deepEqual(output, { verdict: 'passed', reason: 'SonarCloud quality gate passed for candidate commit',
    prUrl: 'https://github.com/acme/repo/pull/17' });
  assert.deepEqual(f.calls.find((c) => c[1] === 'push'),
    ['git', 'push', `--force-with-lease=refs/heads/${branch}:`, 'origin', `${sha}:refs/heads/${branch}`]);
  assert.equal(f.calls.filter((c) => c[2] === 'POST').length, 1);
  assert.equal(f.calls.filter((c) => c[1]?.endsWith('/pulls/17')).length, 2);
  const sonarCall = f.calls.find((c) => c[1]?.includes('sonarcloud.io'));
  assert.equal(new URL(sonarCall[1]).searchParams.get('project'), 'project');
});

test('create-only lease rejects a concurrently created fast-forwardable ref', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gate-lease-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const templates = path.join(dir, 'templates');
  await mkdir(templates);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEMPLATE_DIR: templates };
  execFileSync('git', ['init', '--bare', '--quiet', remote], { env });
  execFileSync('git', ['init', '--quiet', work], { env });
  const git = (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('config', 'user.name', 'Gate test');
  git('config', 'user.email', 'gate-test@example.invalid');
  git('commit', '--quiet', '--allow-empty', '-m', 'ancestor');
  const ancestor = git('rev-parse', 'HEAD');
  git('commit', '--quiet', '--allow-empty', '-m', 'candidate');
  const candidate = git('rev-parse', 'HEAD');
  const ref = `refs/heads/${branch}`;
  assert.equal(git('ls-remote', '--heads', remote, ref), '');
  git('push', '--quiet', remote, `${ancestor}:${ref}`);
  git('merge-base', '--is-ancestor', ancestor, candidate);
  assert.throws(() => git('push', `--force-with-lease=${ref}:`, remote, `${candidate}:${ref}`));
  assert.equal(git('ls-remote', '--heads', remote, ref).split(/\s+/)[0], ancestor);
  const newRef = 'refs/heads/fresh';
  git('push', '--quiet', `--force-with-lease=${newRef}:`, remote, `${candidate}:${newRef}`);
  assert.equal(git('ls-remote', '--heads', remote, newRef).split(/\s+/)[0], candidate);
});

test('reuses PR after a crash and reconciles a concurrent creation', async () => {
  for (const opts of [{ existing: true }, { existing: false, createConflict: true }]) {
    const f = fixture(opts);
    assert.equal((await gatekeeper(f.args)).verdict, 'passed');
    assert.equal(f.calls.filter((c) => c[2] === 'POST').length, opts.existing ? 0 : 1);
  }
});

test('does not create a duplicate when an existing PR is closed', async () => {
  const f = fixture();
  const fetch = f.args.fetch;
  f.args.fetch = async (url, init) => {
    if (new URL(url).pathname.endsWith('/pulls') && !init.method) {
      return { ok: true, status: 200, json: async () => [{ ...pr(), state: 'closed' }] };
    }
    return fetch(url, init);
  };
  const result = await gatekeeper(f.args);
  assert.equal(result.verdict, 'unavailable');
  assert.equal(result.prUrl, 'https://github.com/acme/repo/pull/17');
  assert.match(result.reason, /not open/);
  assert.equal(f.calls.some((call) => call[2] === 'POST'), false);
});

test('reuses an identical remote branch and refuses a different remote commit', async () => {
  let f = fixture({ remoteHead: `${sha}\trefs/heads/${branch}` });
  assert.equal((await gatekeeper(f.args)).verdict, 'passed');
  assert.equal(f.calls.some((c) => c[1] === 'push'), false);
  f = fixture({ remoteHead: `${other}\trefs/heads/${branch}` });
  const result = await gatekeeper(f.args);
  assert.equal(result.verdict, 'failed');
  assert.match(result.reason, /Remote candidate branch/);
  assert.equal(f.calls.some((c) => c[1] === 'push'), false);
});

test('fails closed on local mismatch, wrong remote, changed head and failing gate', async () => {
  for (const opts of [{ local: other }, { remote: 'https://github.com/other/repo.git' },
    { heads: [other] }, { heads: [sha, other] }, { sonar: () => [sonarEntry('ERROR')] },
    { sonar: () => [sonarEntry('WARN')] }]) {
    const f = fixture(opts);
    assert.equal((await gatekeeper(f.args)).verdict, 'failed');
    if (opts.local || opts.remote) assert.equal(f.calls.some((c) => c[1] === 'push'), false);
  }
});

test('does not accept main, wrong PR, stale revision or incomplete Sonar data', async () => {
  for (const entry of [sonarEntry('OK', other), { ...sonarEntry(), key: '18' },
    { ...sonarEntry(), branch: 'main' }, { ...sonarEntry(), commit: undefined },
    { ...sonarEntry(), status: undefined }]) {
    const f = fixture({ sonar: () => [entry] });
    f.args.timeoutMs = 15;
    const output = await gatekeeper(f.args);
    assert.equal(output.verdict, 'timed_out');
    assert.equal(f.calls.filter((c) => c[1]?.includes('sonarcloud.io')).every((c) => c[1].includes('/api/project_pull_requests/list?')), true);
  }
});

test('waits for candidate analysis and rejects unavailable quality gates', async () => {
  let f = fixture({ sonar: (i) => [sonarEntry(i ? 'OK' : 'PENDING', i ? sha : other)] });
  assert.equal((await gatekeeper(f.args)).verdict, 'passed');
  f = fixture({ sonar: () => [sonarEntry('NONE')] });
  assert.equal((await gatekeeper(f.args)).verdict, 'unavailable');
  f = fixture({ sonar: () => [sonarEntry(), sonarEntry()] });
  assert.equal((await gatekeeper(f.args)).verdict, 'unavailable');
});

test('bounds stuck operations and does not leak errors or secrets', async () => {
  const f = fixture();
  f.args.timeoutMs = 15;
  f.args.git = () => new Promise(() => {});
  assert.equal((await gatekeeper(f.args)).verdict, 'timed_out');
  f.args.git = async () => { throw new Error('secret-github secret-sonar'); };
  const output = await gatekeeper(f.args);
  assert.equal(output.verdict, 'unavailable');
  assert.doesNotMatch(JSON.stringify(output), /secret/);
  f.args.commit = 'main';
  assert.equal((await gatekeeper(f.args)).verdict, 'unavailable');
  f.args.commit = sha;
  f.args.branch = 'main';
  assert.equal((await gatekeeper(f.args)).verdict, 'unavailable');
});

test('reports sanitized failure stages and HTTP statuses without disclosing errors', async () => {
  for (const [command, expected] of [['rev-parse', 'repository validation'],
    ['ls-remote', 'git authentication'], ['push', 'branch push']]) {
    const f = fixture();
    const git = f.args.git;
    f.args.git = async (args, options) => {
      if (args[0] === command) throw Object.assign(new Error('secret-github secret-sonar'), { code: 'EACCES' });
      return git(args, options);
    };
    const output = await gatekeeper(f.args);
    assert.equal(output.reason, `Gatekeeper ${expected}: permission denied`);
    assert.doesNotMatch(JSON.stringify(output), /secret|Authorization/);
  }
  for (const [kind, expected, status] of [['lookup', 'PR lookup', 403],
    ['create', 'PR creation', 403], ['sonar', 'SonarCloud API lookup', 401]]) {
    const f = fixture({ existing: kind !== 'create' });
    const fetch = f.args.fetch;
    f.args.fetch = async (url, init) => {
      const parsed = new URL(url);
      if ((kind === 'lookup' && parsed.pathname.endsWith('/pulls') && !init.method) ||
          (kind === 'create' && init.method === 'POST') ||
          (kind === 'sonar' && parsed.hostname === 'sonarcloud.io')) {
        return { ok: false, status, json: async () => { throw new Error('secret-github secret-sonar'); } };
      }
      return fetch(url, init);
    };
    const output = await gatekeeper(f.args);
    assert.equal(output.reason, `Gatekeeper ${expected}: HTTP ${status}`);
    assert.doesNotMatch(JSON.stringify(output), /secret|Authorization/);
    if (kind === 'lookup') assert.equal(f.calls.some((call) => call[2] === 'POST'), false);
  }
});

test('retains HTTP 422 when PR creation cannot be reconciled', async () => {
  const f = fixture({ existing: false });
  const fetch = f.args.fetch;
  f.args.fetch = async (url, init) => init.method === 'POST'
    ? { ok: false, status: 422 }
    : fetch(url, init);
  const output = await gatekeeper(f.args);
  assert.equal(output.reason, 'Gatekeeper PR creation: HTTP 422');
  assert.equal(output.verdict, 'unavailable');
});

test('HTTPS git authentication never exposes credentials or a token socket', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gate-git-'));
  const oldPath = process.env.PATH;
  const oldLog = process.env.GATE_TEST_LOG;
  const oldSha = process.env.GATE_TEST_SHA;
  const oldGithub = process.env.GITHUB_TOKEN;
  const oldSonar = process.env.SONAR_TOKEN;
  const oldTmp = process.env.TMPDIR;
  t.after(async () => {
    process.env.PATH = oldPath;
    if (oldLog === undefined) delete process.env.GATE_TEST_LOG; else process.env.GATE_TEST_LOG = oldLog;
    if (oldSha === undefined) delete process.env.GATE_TEST_SHA; else process.env.GATE_TEST_SHA = oldSha;
    if (oldGithub === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = oldGithub;
    if (oldSonar === undefined) delete process.env.SONAR_TOKEN; else process.env.SONAR_TOKEN = oldSonar;
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, 'git'), `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nconst network = args[0] === 'push' || args[0] === 'ls-remote';\nlet authenticated = false;\nlet reused = false;\nif (network) {\n  const ask = () => spawnSync(process.env.GIT_ASKPASS, ['Password for https://github.com:'], { encoding: 'utf8' });\n  authenticated = ask().status === 0;\n  reused = 'NIGHTSHIFT_GATE_SOCKET' in process.env;\n}\nfs.appendFileSync(process.env.GATE_TEST_LOG, JSON.stringify({args, env: process.env, authenticated, reused}) + '\\n');\nif (args[0] === 'rev-parse') console.log(process.env.GATE_TEST_SHA);\nif (args[0] === 'remote') console.log('https://github.com/acme/repo.git');\n`, { mode: 0o700 });
  const longTmp = path.join(dir, 'long-temp-directory-'.repeat(6));
  await mkdir(longTmp);
  process.env.TMPDIR = longTmp;
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  process.env.GATE_TEST_LOG = path.join(dir, 'git.json');
  process.env.GATE_TEST_SHA = sha;
  process.env.GITHUB_TOKEN = 'fake-github-token-9281';
  process.env.SONAR_TOKEN = 'fake-sonar-token-9281';
  const f = fixture();
  delete f.args.git;
  f.args.timeoutMs = 5000;
  assert.equal((await gatekeeper(f.args)).verdict, 'passed');
  const logged = (await readFile(process.env.GATE_TEST_LOG, 'utf8')).trim().split('\n').map(JSON.parse);
  for (const entry of logged) {
    assert.equal('GITHUB_TOKEN' in entry.env, false);
    assert.equal('SONAR_TOKEN' in entry.env, false);
    assert.doesNotMatch(JSON.stringify(entry), /secret-github|secret-sonar|fake-(?:github|sonar)-token-9281/);
    if (entry.args[0] === 'push' || entry.args[0] === 'ls-remote') {
      assert.equal(entry.env.GIT_ASKPASS, '/usr/bin/false');
      assert.equal(entry.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal('NIGHTSHIFT_GATE_SOCKET' in entry.env, false);
      assert.notEqual(entry.env.GIT_CONFIG_KEY_0, 'credential.helper');
      assert.equal(entry.authenticated, false);
      assert.equal(entry.reused, false);
    }
    assert.equal(entry.env.GIT_CONFIG_KEY_0, 'core.hooksPath');
    assert.equal(entry.env.GIT_CONFIG_VALUE_0, '/dev/null');
  }
});

test('gatekeeper push disables a configured host hook without discarding inherited Git configuration', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gate-hooks-'));
  const repo = path.join(dir, 'repo');
  const remote = path.join(dir, 'remote.git');
  const bin = path.join(dir, 'bin');
  const hooks = path.join(dir, 'hooks');
  const marker = path.join(dir, 'hook-ran');
  await Promise.all([mkdir(repo), mkdir(bin), mkdir(hooks)]);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const setupEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => execFileSync(realGit, ['-C', repo, ...args], { env: setupEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync(realGit, ['init', '--bare', '--quiet', remote], { env: setupEnv });
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  const commit = git('rev-parse', 'HEAD');
  await writeFile(path.join(hooks, 'pre-push'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  git('config', 'core.hooksPath', hooks);
  git('push', '--quiet', remote, `${commit}:refs/heads/hook-probe`);
  assert.equal((await readFile(marker, 'utf8')), '');
  await rm(marker);
  await writeFile(path.join(bin, 'git'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'rev-parse') console.log(process.env.GATE_TEST_SHA);
if (args[0] === 'remote') console.log('https://github.com/acme/repo.git');
if (args[0] === 'push') {
  const result = spawnSync(process.env.GATE_REAL_GIT, ['-C', process.env.GATE_REPO, 'push', args[1], process.env.GATE_REMOTE, args[3]], { stdio: 'ignore' });
  process.exit(result.status ?? 1);
}
`, { mode: 0o700 });
  const keys = ['PATH', 'GATE_TEST_SHA', 'GATE_REAL_GIT', 'GATE_REPO', 'GATE_REMOTE',
    'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${old.PATH}`, GATE_TEST_SHA: commit,
    GATE_REAL_GIT: realGit, GATE_REPO: repo, GATE_REMOTE: remote,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.useConfigOnly', GIT_CONFIG_VALUE_0: 'false' });
  const f = fixture();
  delete f.args.git;
  f.args.commit = commit;
  f.args.timeoutMs = 5000;
  // Stop after the real push; this test does not make HTTP requests.
  f.args.fetch = async () => { throw new Error('stop after push'); };
  assert.match((await gatekeeper(f.args)).reason, /PR lookup/);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.equal(git('ls-remote', '--heads', remote, `refs/heads/${branch}`).split(/\s+/)[0], commit);
});

test('HTTPS push preserves an existing Git credential helper and fails closed without one', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gate-helper-'));
  const bin = path.join(dir, 'bin');
  await mkdir(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const helper = path.join(dir, 'credential-helper');
  const config = path.join(dir, 'gitconfig');
  const log = path.join(dir, 'calls.jsonl');
  const keys = ['PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GATE_REAL_GIT',
    'GATE_TEST_LOG', 'GATE_TEST_SHA', 'GATE_USE_FALLBACK', 'GITHUB_TOKEN', 'SONAR_TOKEN', 'TMPDIR'];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(helper, '#!/bin/sh\nif [ "$1" = get ]; then printf "username=existing-user\\npassword=existing-fake-credential\\n\\n"; fi\n', { mode: 0o700 });
  execFileSync(realGit, ['config', '--file', config, 'credential.helper', helper]);
  await writeFile(path.join(bin, 'git'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'rev-parse') console.log(process.env.GATE_TEST_SHA);
if (args[0] === 'remote') console.log('https://github.com/acme/repo.git');
if (args[0] === 'ls-remote' || args[0] === 'push') {
  const fallback = process.env.GATE_USE_FALLBACK === '1';
  const gitArgs = fallback ? ['-c', 'credential.helper=', 'credential', 'fill'] : ['credential', 'fill'];
  const fill = spawnSync(process.env.GATE_REAL_GIT, gitArgs, {
    input: 'protocol=https\\nhost=github.com\\n\\n', encoding: 'utf8'
  });
  const helperUsed = fill.status === 0 && fill.stdout.includes(
    fallback ? 'password=secret-github\\n' : 'password=existing-fake-credential\\n');
  const safe = !JSON.stringify(process.env).includes('fake-github-token-9281') &&
    !JSON.stringify(process.env).includes('fake-sonar-token-9281');
  fs.appendFileSync(process.env.GATE_TEST_LOG, JSON.stringify({ args, helperUsed, safe,
    cwd: process.cwd(), absolute: path.isAbsolute(process.env.GIT_ASKPASS),
    executable: !!(fs.statSync(process.env.GIT_ASKPASS).mode & 0o100),
    socketPresent: 'NIGHTSHIFT_GATE_SOCKET' in process.env }) + '\\n');
  if (!helperUsed) process.exit(1);
}
`, { mode: 0o700 });
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${old.PATH}`, GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: '1', GATE_REAL_GIT: realGit, GATE_TEST_LOG: log, GATE_TEST_SHA: sha,
    GITHUB_TOKEN: 'fake-github-token-9281', SONAR_TOKEN: 'fake-sonar-token-9281',
    TMPDIR: path.relative(process.cwd(), dir) });
  const f = fixture();
  delete f.args.git;
  f.args.cwd = dir;
  f.args.timeoutMs = 5000;
  assert.equal((await gatekeeper(f.args)).verdict, 'passed');
  process.env.GATE_USE_FALLBACK = '1';
  assert.equal((await gatekeeper(f.args)).verdict, 'unavailable');
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map((call) => call.args[0]), ['ls-remote', 'push', 'ls-remote']);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.helperUsed, index < 2);
    assert.equal(call.safe, true);
    assert.equal(call.cwd, dir);
    assert.equal(call.absolute && call.executable, true);
    assert.equal(call.socketPresent, false);
    assert.doesNotMatch(JSON.stringify(call), /existing-fake-credential|secret-github|secret-sonar/);
  }
  assert.deepEqual(calls[1].args, ['push', `--force-with-lease=refs/heads/${branch}:`, 'origin', `${sha}:refs/heads/${branch}`]);
});

test('a late operation cannot continue to push after timeout', async () => {
  const f = fixture();
  const original = f.args.git;
  f.args.timeoutMs = 10;
  f.args.git = async (args, options) => {
    if (args[0] === 'check-ref-format') await new Promise((resolve) => setTimeout(resolve, 25));
    return original(args, options);
  };
  assert.equal((await gatekeeper(f.args)).verdict, 'timed_out');
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(f.calls.some((c) => c[1] === 'push'), false);
});

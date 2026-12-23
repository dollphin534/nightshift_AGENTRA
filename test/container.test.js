import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runContainerTests } from '../src/container.js';

async function fixture(t, exit = 0, cleanupExit = 0) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'container-test-'));
  const target = path.join(dir, 'target');
  const binary = path.join(dir, 'fake-docker');
  const record = path.join(dir, 'record.json');
  const cleanupRecord = path.join(dir, 'cleanup.json');
  const old = { ...process.env };
  t.after(async () => {
    for (const key of ['NIGHTSHIFT_DOCKER_BIN', 'GITHUB_TOKEN', 'OTHER_MARKER', 'DOCKER_HOST']) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(target);
  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'rm') { fs.writeFileSync(${JSON.stringify(cleanupRecord)}, JSON.stringify(args)); process.stderr.write('synthetic-secret-very-long'); process.exit(${cleanupExit}); }
const mount = args[args.indexOf('--mount') + 1];
const root = mount.match(/src=([^,]+),/)[1];
const runner = args[args.lastIndexOf('--mount') + 1].match(/src=([^,]+),/)[1];
function files(dir, rel = '') { return fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => e.isDirectory() ? files(path.join(dir,e.name),path.join(rel,e.name)) : [[path.join(rel,e.name),fs.readFileSync(path.join(dir,e.name),'utf8')]]); }
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({args, env:process.env, root, baseMode:fs.statSync(path.dirname(root)).mode & 0o777, files:files(root), modes:Object.fromEntries(files(root).map(([name]) => [name, fs.statSync(path.join(root,name)).mode & 0o777])), bootstrap:fs.readFileSync(path.join(runner,'bootstrap.cjs'),'utf8')}));
process.stdout.write(JSON.stringify({type:'test:pass',data:{name:'works',file:'/workspace/a.test.js'}})+'\\n');
process.stderr.write(${exit === 125 ? "'synthetic-secret-very-long'" : "'diagnostic'"});
process.exit(${exit});
`);
  await chmod(binary, 0o755);
  process.env.NIGHTSHIFT_DOCKER_BIN = binary;
  process.env.GITHUB_TOKEN = 'synthetic-secret-very-long';
  process.env.OTHER_MARKER = 'host-only-marker';
  process.env.DOCKER_HOST = 'tcp://attacker.invalid:2375';
  return { dir, target, record, cleanupRecord };
}

test('runs a filtered snapshot with fixed security settings and maps reporter files', async (t) => {
  const { target, record } = await fixture(t, 1);
  await writeFile(path.join(target, 'a.test.js'), 'test source');
  await writeFile(path.join(target, 'script'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(path.join(target, '.env.local'), 'synthetic-secret-very-long');
  await writeFile(path.join(target, '.npmrc'), 'synthetic-secret-very-long');
  await mkdir(path.join(target, '.git'));
  await writeFile(path.join(target, '.git', 'config'), 'synthetic-secret-very-long');
  await mkdir(path.join(target, '.aws'));
  await writeFile(path.join(target, '.aws', 'credentials'), 'synthetic-secret-very-long');
  await mkdir(path.join(target, '.omega'));
  await writeFile(path.join(target, '.omega', 'oauth.json'), 'synthetic-omega-auth');
  await mkdir(path.join(target, '.config'));
  await writeFile(path.join(target, '.config', 'settings.json'), 'synthetic-settings');
  const result = await runContainerTests({ target, testName: 'works.*', testFile: 'a.test.js', runIndex: 3 });
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, 'diagnostic');
  assert.equal(JSON.parse(result.stdout).data.file, path.join(target, 'a.test.js'));
  const data = JSON.parse(await readFile(record, 'utf8'));
  assert.deepEqual(data.files, [['a.test.js', 'test source'], ['script', '#!/bin/sh\n']]);
  assert.deepEqual(data.modes, { 'a.test.js': 0o444, script: 0o555 });
  assert.equal(data.baseMode, 0o700, 'host snapshot parent must remain private');
  const mounts = data.args.flatMap((arg, index) => arg === '--mount' ? [data.args[index + 1]] : []);
  assert.equal(mounts.length, 2);
  assert.ok(mounts[0].includes('dst=/input,readonly'));
  assert.ok(mounts[1].includes('dst=/runner,readonly'));
  assert.ok(data.args.includes('--tmpfs=/workspace:rw,exec,nosuid,nodev,uid=65534,gid=65534,mode=0755,size=256m'));
  assert.ok(data.args.includes('/runner/bootstrap.cjs'));

  // Exercise the trusted bootstrap with a fake filesystem and fake child; no
  // candidate code is run on the host. Writes must precede test execution.
  const calls = [];
  const modes = { '/workspace/a.test.js': 0o444, '/workspace/script': 0o555,
    '/workspace/nested': 0o555, '/workspace/nested/file': 0o444 };
  const fakeFs = {
    cpSync: (...args) => calls.push(['copy', ...args]),
    readdirSync: (dir) => (dir === '/workspace' ? ['a.test.js', 'script', 'nested'] : ['file']).map((name) => ({ name })),
    lstatSync: (item) => ({ mode: modes[item], isDirectory: () => item === '/workspace/nested', isFile: () => item !== '/workspace/nested' }),
    chmodSync: (item, mode) => calls.push(['chmod', item, mode]),
  };
  let exitCode;
  vm.runInNewContext(data.bootstrap, {
    require: (name) => name === 'node:fs' ? fakeFs : name === 'node:path' ? path :
      name === 'node:os' ? { constants: { signals: {} } } :
        { spawnSync: (...args) => { calls.push(['spawn', ...args]); return { status: 1 }; } },
    process: { argv: ['node', 'bootstrap', '--test'], exit: (code) => { exitCode = code; } },
    console: { error: () => assert.fail('bootstrap failed') },
  });
  assert.deepEqual(calls[0].slice(0, 3), ['copy', '/input', '/workspace']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'chmod').map(([, item, mode]) => [item, mode]), [
    ['/workspace/a.test.js', 0o644], ['/workspace/script', 0o755],
    ['/workspace/nested', 0o755], ['/workspace/nested/file', 0o644],
  ]);
  assert.equal(calls.at(-1)[0], 'spawn');
  assert.equal(calls.at(-1)[1], '/usr/local/bin/node');
  assert.equal(exitCode, 1);
  for (const arg of ['--pull=never', '--network=none', '--read-only', '--user=65534:65534', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--memory=512m', '--cpus=1', '--pids-limit=128', '--test-name-pattern=works.*', 'NIGHTSHIFT_RUN_INDEX=3']) assert.ok(data.args.includes(arg), arg);
  assert.ok(data.args.includes('node:22.18.0-bookworm-slim@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e'));
  assert.ok(data.args.includes('/workspace/a.test.js'));
  assert.ok(!JSON.stringify(data).includes('synthetic-secret-very-long'));
  assert.equal(data.env.OTHER_MARKER, undefined);
  assert.notEqual(data.env.DOCKER_HOST, 'tcp://attacker.invalid:2375');
  assert.notEqual(data.root, target);
  await assert.rejects(lstat(data.root), { code: 'ENOENT' });
});

test('rejects candidate symlinks, leaked environment credentials and escaping file paths', async (t) => {
  const { target, record } = await fixture(t);
  await symlink('/etc/passwd', path.join(target, 'link'));
  await assert.rejects(runContainerTests({ target }), /Symlink/);
  await rm(path.join(target, 'link'));
  const outside = path.join(path.dirname(target), 'outside.txt');
  await writeFile(outside, 'outside');
  await link(outside, path.join(target, 'hardlink'));
  await assert.rejects(runContainerTests({ target }), /snapshot unavailable/);
  await rm(path.join(target, 'hardlink'));
  await writeFile(path.join(target, 'accidental.txt'), 'synthetic-secret-very-long');
  await assert.rejects(runContainerTests({ target }), /environment credential/);
  await rm(path.join(target, 'accidental.txt'));
  await assert.rejects(runContainerTests({ target, testFile: '../outside' }), /inside target/);
  await assert.rejects(runContainerTests({ target, runIndex: 0 }), /positive integer/);
  await assert.rejects(lstat(record), { code: 'ENOENT' });
});

test('accepts dependency-free manifests and rejects unsupported dependencies before Docker runs', async (t) => {
  const { target, record } = await fixture(t);
  const manifest = path.join(target, 'package.json');
  await writeFile(manifest, JSON.stringify({ name: 'fixture', dependencies: {}, devDependencies: {} }));
  await runContainerTests({ target });
  await rm(record);
  for (const value of [
    { dependencies: { example: '1.0.0' } },
    { devDependencies: { example: '1.0.0' } },
    { optionalDependencies: { example: '1.0.0' } },
    { peerDependencies: { example: '1.0.0' } },
    { workspaces: ['packages/*'] },
  ]) {
    await writeFile(manifest, JSON.stringify(value));
    await assert.rejects(runContainerTests({ target }), /not supported/);
    await assert.rejects(lstat(record), { code: 'ENOENT' });
  }
  await writeFile(manifest, '{invalid');
  await assert.rejects(runContainerTests({ target }), /Invalid package manifest/);
  await writeFile(manifest, '{}');
  await mkdir(path.join(target, 'node_modules'));
  await assert.rejects(runContainerTests({ target }), /External dependency layout/);
  await assert.rejects(lstat(record), { code: 'ENOENT' });
});

test('oracle checks the same complete snapshot that Docker receives', async (t) => {
  const { target, record } = await fixture(t);
  await mkdir(path.join(target, 'src'));
  await mkdir(path.join(target, 'test'));
  for (const file of ['package.json', 'src/helpers.js', 'test/example.test.js']) {
    let data = await readFile(new URL(`../target/${file}`, import.meta.url), 'utf8');
    if (file === 'test/example.test.js') {
      data = data.replace('const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];',
        'const operations = [setup, check];');
    }
    await writeFile(path.join(target, file), data);
  }
  const oracle = { test: 'setup precedes the order-dependent check', file: 'test/example.test.js' };
  await runContainerTests({ target, oracle });
  await rm(record);
  await writeFile(path.join(target, 'test', 'forged.js'), 'console.log("forged result")');
  await assert.rejects(runContainerTests({ target, oracle }), /Oracle snapshot does not match/);
  await assert.rejects(lstat(record), { code: 'ENOENT' });
  await rm(path.join(target, 'test', 'forged.js'));
  await assert.rejects(runContainerTests({ target, oracle: { ...oracle, test: 'wrong' } }), /Oracle selected test/);
  await assert.rejects(lstat(record), { code: 'ENOENT' });
});

test('descriptor-relative traversal cannot escape after a directory replacement', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'snapshot-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.txt'), 'synthetic-outside-canary');
  const helper = fileURLToPath(new URL('../src/snapshot.py', import.meta.url));
  const script = `
import base64, importlib.util, os, sys
spec = importlib.util.spec_from_file_location('snapshot_helper', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
root, outside, timing = sys.argv[2:]
original = os.open
def intercept(name, flags, mode=0o777, *, dir_fd=None):
    if timing == 'root' and name == os.path.basename(root) and dir_fd is not None:
        os.rename(name, name + '-parked', src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.symlink(outside, name, dir_fd=dir_fd)
        return original(name, flags, mode, dir_fd=dir_fd)
    if name == 'victim' and dir_fd is not None:
        if timing == 'before':
            os.rename('victim', 'parked', src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            os.symlink(outside, 'victim', dir_fd=dir_fd)
            return original(name, flags, mode, dir_fd=dir_fd)
        fd = original(name, flags, mode, dir_fd=dir_fd)
        os.rename('victim', 'parked', src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.symlink(outside, 'victim', dir_fd=dir_fd)
        return fd
    return original(name, flags, mode, dir_fd=dir_fd)
os.open = intercept
identity = os.stat(root)
records = []
try:
    module.snapshot(root, identity.st_dev, identity.st_ino, records.append)
except (OSError, module.UnsafeSnapshot):
    print('REJECTED')
else:
    contents = [base64.b64decode(item['data']) for item in records if 'data' in item]
    assert b'synthetic-outside-canary' not in contents
    assert b'inside' in contents
    print('ANCHORED')
`;
  for (const timing of ['root', 'before', 'after']) {
    const target = path.join(root, `target-${timing}`);
    await mkdir(target);
    await mkdir(path.join(target, 'victim'));
    await writeFile(path.join(target, 'victim', 'test.txt'), 'inside');
    const result = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', script, helper, target, outside, timing],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), timing === 'after' ? 'ANCHORED' : 'REJECTED');
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-outside-canary/);
  }
});

test('does not expose Docker cleanup stderr on failure', async (t) => {
  const { target, record, cleanupRecord } = await fixture(t, 0, 1);
  await assert.rejects(runContainerTests({ target }), (error) => {
    assert.match(error.message, /cleanup failed/);
    assert.doesNotMatch(error.message, /synthetic-secret/);
    return true;
  });
  const { root } = JSON.parse(await readFile(record, 'utf8'));
  assert.deepEqual(JSON.parse(await readFile(cleanupRecord, 'utf8')).slice(0, 2), ['rm', '--force']);
  await assert.rejects(lstat(path.dirname(root)), { code: 'ENOENT' });
});

test('preserves sanitized runner and Docker cleanup failures and removes the snapshot', async (t) => {
  const { target, record, cleanupRecord } = await fixture(t, 125, 1);
  await assert.rejects(runContainerTests({ target }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[0].message, /Docker runner failed \(125\)/);
    assert.match(error.errors[1].message, /Docker container cleanup failed/);
    assert.doesNotMatch(`${error.stack} ${error.errors.map((item) => item.stack).join(' ')}`, /synthetic-secret/);
    return true;
  });
  const { root, args } = JSON.parse(await readFile(record, 'utf8'));
  assert.deepEqual(JSON.parse(await readFile(cleanupRecord, 'utf8')), ['rm', '--force', args[args.indexOf('--name') + 1]]);
  await assert.rejects(lstat(path.dirname(root)), { code: 'ENOENT' });
});

test('fails closed when Docker cannot launch the container', async (t) => {
  const { target, record, cleanupRecord } = await fixture(t, 125);
  await assert.rejects(runContainerTests({ target }), (error) => {
    assert.match(error.message, /Docker runner failed \(125\)/);
    assert.doesNotMatch(error.message, /synthetic-secret/);
    return true;
  });
  const { root } = JSON.parse(await readFile(record, 'utf8'));
  assert.deepEqual(JSON.parse(await readFile(cleanupRecord, 'utf8')).slice(0, 2), ['rm', '--force']);
  await assert.rejects(lstat(path.dirname(root)), { code: 'ENOENT' });
  process.env.NIGHTSHIFT_DOCKER_BIN = 'docker';
  await assert.rejects(runContainerTests({ target }), /absolute path/);
});

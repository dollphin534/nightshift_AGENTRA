import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContainerTests } from '../src/container.js';

async function fixture(t, exit = 0) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'container-test-'));
  const target = path.join(dir, 'target');
  const binary = path.join(dir, 'fake-docker');
  const record = path.join(dir, 'record.json');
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
if (args[0] === 'rm') process.exit(0);
const mount = args[args.indexOf('--mount') + 1];
const root = mount.match(/src=([^,]+),/)[1];
function files(dir, rel = '') { return fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => e.isDirectory() ? files(path.join(dir,e.name),path.join(rel,e.name)) : [[path.join(rel,e.name),fs.readFileSync(path.join(dir,e.name),'utf8')]]); }
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({args, env:process.env, root, files:files(root)}));
process.stdout.write(JSON.stringify({type:'test:pass',data:{name:'works',file:'/workspace/a.test.js'}})+'\\n');
process.stderr.write('diagnostic');
process.exit(${exit});
`);
  await chmod(binary, 0o755);
  process.env.NIGHTSHIFT_DOCKER_BIN = binary;
  process.env.GITHUB_TOKEN = 'synthetic-secret-very-long';
  process.env.OTHER_MARKER = 'host-only-marker';
  process.env.DOCKER_HOST = 'tcp://attacker.invalid:2375';
  return { dir, target, record };
}

test('runs a filtered snapshot with fixed security settings and maps reporter files', async (t) => {
  const { target, record } = await fixture(t, 1);
  await writeFile(path.join(target, 'a.test.js'), 'test source');
  await writeFile(path.join(target, '.env.local'), 'synthetic-secret-very-long');
  await writeFile(path.join(target, '.npmrc'), 'synthetic-secret-very-long');
  await mkdir(path.join(target, '.git'));
  await writeFile(path.join(target, '.git', 'config'), 'synthetic-secret-very-long');
  await mkdir(path.join(target, '.aws'));
  await writeFile(path.join(target, '.aws', 'credentials'), 'synthetic-secret-very-long');
  const result = await runContainerTests({ target, testName: 'works.*', testFile: 'a.test.js', runIndex: 3 });
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, 'diagnostic');
  assert.equal(JSON.parse(result.stdout).data.file, path.join(target, 'a.test.js'));
  const data = JSON.parse(await readFile(record, 'utf8'));
  assert.deepEqual(data.files, [['a.test.js', 'test source']]);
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
  await writeFile(path.join(target, 'accidental.txt'), 'synthetic-secret-very-long');
  await assert.rejects(runContainerTests({ target }), /environment credential/);
  await rm(path.join(target, 'accidental.txt'));
  await assert.rejects(runContainerTests({ target, testFile: '../outside' }), /inside target/);
  await assert.rejects(runContainerTests({ target, runIndex: 0 }), /positive integer/);
  await assert.rejects(lstat(record), { code: 'ENOENT' });
});

test('fails closed when Docker cannot launch the container', async (t) => {
  const { target } = await fixture(t, 125);
  await assert.rejects(runContainerTests({ target }), /Docker runner failed \(125\)/);
  process.env.NIGHTSHIFT_DOCKER_BIN = 'docker';
  await assert.rejects(runContainerTests({ target }), /absolute path/);
});

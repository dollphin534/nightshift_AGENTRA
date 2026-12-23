import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runContainerTests } from '../src/container.js';

// Only synthetic values are used. The external file must never be mounted.
const root = await mkdtemp(path.join(tmpdir(), 'nightshift-canary-'));
const target = path.join(root, 'candidate');
const outside = path.join(root, 'outside-canary');
const keys = ['GITHUB_TOKEN', 'SONAR_TOKEN', 'OMEGA_API_KEY', 'HOST_CANARY'];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
try {
  await mkdir(target);
  await mkdir(path.join(target, '.git'));
  await writeFile(path.join(target, '.git', 'config'), 'synthetic-git-canary');
  await writeFile(path.join(target, '.env'), 'synthetic-env-canary');
  await writeFile(outside, 'synthetic-external-canary');
  Object.assign(process.env, {
    GITHUB_TOKEN: 'synthetic-github-canary-93261',
    SONAR_TOKEN: 'synthetic-sonar-canary-93261',
    OMEGA_API_KEY: 'synthetic-omega-canary-93261',
    HOST_CANARY: 'synthetic-host-canary-93261',
  });
  await writeFile(path.join(target, 'isolation.test.cjs'), `
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
test('isolated candidate', async () => {
  assert.notEqual(process.getuid(), 0);
  for (const key of ['GITHUB_TOKEN', 'SONAR_TOKEN', 'OMEGA_API_KEY', 'HOST_CANARY']) assert.equal(process.env[key], undefined);
  for (const file of [${JSON.stringify(outside)}, '/var/run/docker.sock', '/run/docker.sock', '/workspace/.git', '/workspace/.env', '/home/node/.omega']) assert.equal(fs.existsSync(file), false);
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  assert.match(status, /^CapEff:\\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\\s+1$/m);
  fs.writeFileSync('/workspace/writable-check', 'ok');
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '192.0.2.1', port: 80 });
    socket.setTimeout(1500);
    socket.on('connect', () => { socket.destroy(); reject(new Error('network access available')); });
    socket.on('error', () => { socket.destroy(); resolve(); });
    socket.on('timeout', () => { socket.destroy(); reject(new Error('network isolation not established')); });
  });
});
`);
  const result = await runContainerTests({ target, runIndex: 1 });
  assert.equal(result.status, 0, 'container isolation test did not pass');
  const events = result.stdout.split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(events.some((event) => event.type === 'test:pass' && event.data?.name === 'isolated candidate'));
  await assert.rejects(readFile(path.join(target, 'writable-check')), { code: 'ENOENT' });
  console.log('Docker isolation canary: passed');
} finally {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
  await rm(root, { recursive: true, force: true });
}

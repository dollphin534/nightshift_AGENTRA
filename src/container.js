import { execFile, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateSetupOrderCandidate } from './oracle.js';

// Official Node image, pinned to an operator-verified multi-architecture digest.
// Operators must provision this exact image locally; the runner never pulls it.
const IMAGE = 'node:22.18.0-bookworm-slim@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e';
const REPORTER = fileURLToPath(new URL('./hunter-reporter.js', import.meta.url));
const SNAPSHOT_HELPER = fileURLToPath(new URL('./snapshot.py', import.meta.url));
const LIMIT = 16 * 1024 * 1024;
const TIMEOUT = 60_000;

// This trusted bootstrap runs as the unprivileged container user. Neither the
// snapshot nor the reporter bind mount is writable; only the bounded tmpfs is.
const BOOTSTRAP = `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
try {
  fs.cpSync('/input', '/workspace', { recursive: true });
  function writable(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const item = path.join(dir, entry.name);
      const stat = fs.lstatSync(item);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('unsafe snapshot');
      fs.chmodSync(item, stat.mode | 0o200);
      if (stat.isDirectory()) writable(item);
    }
  }
  writable('/workspace');
  const result = spawnSync('/usr/local/bin/node', process.argv.slice(2), { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exit(result.signal ? 128 + (os.constants.signals[result.signal] || 1) : result.status);
} catch {
  console.error('Container test setup failed');
  process.exit(125);
}
`;

function sensitiveValues() {
  return Object.entries(process.env).filter(([key, value]) =>
    /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|AUTH)/i.test(key) && typeof value === 'string' && value.length > 0)
    .map(([, value]) => Buffer.from(value));
}

async function snapshot(source, destination, secrets, identity, oracle) {
  const records = oracle ? [] : null;
  // Python's dir_fd operations use openat/fstatat, which Node does not expose.
  // The helper receives no host environment or credential values; file bytes
  // travel only over its private pipe and are checked before being written.
  const child = spawn('/usr/bin/python3', ['-I', SNAPSHOT_HELPER, source, String(identity.dev), String(identity.ino)], {
    env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  child.stderr.on('data', (chunk) => { if (diagnostic.length < 256) diagnostic += String(chunk).slice(0, 256); });
  const completed = new Promise((resolve) => {
    child.once('error', () => resolve({ code: null }));
    child.once('close', (code) => resolve({ code }));
  });
  try {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      const record = JSON.parse(line);
      const parts = record.directory || record.file;
      if (!Array.isArray(parts) || !parts.length || parts.some((part) =>
        typeof part !== 'string' || !part || part === '.' || part === '..' || part.includes('/') || part.includes('\0'))) {
        throw new Error('Invalid candidate snapshot entry');
      }
      // Dependencies are not provisioned from the host or network. Refuse
      // installed dependency trees instead of copying potentially unsafe links
      // or silently running against a different set in a proof worktree.
      if (parts.includes('node_modules')) throw new Error('External dependency layout is not supported');
      const to = path.join(destination, ...parts);
      if (record.directory) {
        if (records) records.push({ path: parts.join('/'), type: 'directory' });
        await mkdir(to, { mode: 0o755 });
        await chmod(to, 0o755);
      } else {
        if (typeof record.data !== 'string' || typeof record.executable !== 'boolean') throw new Error('Invalid candidate snapshot entry');
        const data = Buffer.from(record.data, 'base64');
        if (secrets.some((secret) => data.includes(secret))) throw new Error('Candidate contains an environment credential');
        if (parts.at(-1) === 'package.json') {
          let manifest;
          try { manifest = JSON.parse(data.toString('utf8')); }
          catch { throw new Error('Invalid package manifest in candidate snapshot'); }
          if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid package manifest in candidate snapshot');
          for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
            if (manifest[field] !== undefined && (manifest[field] === null || typeof manifest[field] !== 'object' || Array.isArray(manifest[field]) || Object.keys(manifest[field]).length)) {
              throw new Error('External dependencies are not supported');
            }
          }
          if (manifest.workspaces !== undefined) throw new Error('Package workspaces are not supported');
        }
        if (records) records.push({ path: parts.join('/'), type: 'file', executable: record.executable, data });
        const mode = record.executable ? 0o555 : 0o444;
        await writeFile(to, data, { mode, flag: 'wx' });
        await chmod(to, mode);
      }
    }
    const result = await completed;
    if (result.code !== 0) {
      if (diagnostic.trim() === 'symlink') throw new Error('Symlink in candidate snapshot');
      throw new Error('Candidate snapshot unavailable or changed');
    }
    if (records) validateSetupOrderCandidate({ ...oracle, candidate: records });
  } catch (error) {
    child.kill();
    await completed;
    if (error instanceof SyntaxError) throw new Error('Candidate snapshot unavailable or changed');
    throw error;
  }
}

function run(binary, args, env, timeout = TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env, encoding: 'utf8', maxBuffer: LIMIT, timeout }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number' && !error.signal) return reject(new Error('Docker CLI could not be executed or exceeded its output limit'));
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        signal: error?.signal ?? null, stdout, stderr });
    });
  });
}

// Rewrite only reporter event source locations, not arbitrary candidate output.
function mapLocations(output, target) {
  return output.split('\n').map((line) => {
    try {
      const event = JSON.parse(line);
      const file = event?.data?.file;
      if ((event.type === 'test:pass' || event.type === 'test:fail') && typeof file === 'string' && file.startsWith('/workspace/')) {
        const relative = file.slice('/workspace/'.length);
        const mapped = path.resolve(target, relative);
        if (mapped.startsWith(`${target}${path.sep}`)) event.data.file = mapped;
        return JSON.stringify(event);
      }
    } catch { /* Preserve non-reporter output verbatim. */ }
    return line;
  }).join('\n');
}

export async function runContainerTests({ target, testName, testFile, runIndex, oracle } = {}) {
  const binary = process.env.NIGHTSHIFT_DOCKER_BIN || (process.platform === 'darwin'
    ? '/Applications/Docker.app/Contents/Resources/bin/docker' : '/usr/bin/docker');
  if (!path.isAbsolute(binary) || binary.includes('\0')) throw new Error('NIGHTSHIFT_DOCKER_BIN must be an absolute path');
  if (typeof target !== 'string' || !target) throw new Error('A target directory is required');
  if (runIndex !== undefined && (!Number.isSafeInteger(runIndex) || runIndex < 1)) throw new Error('runIndex must be a positive integer');
  if (testName !== undefined && typeof testName !== 'string') throw new Error('testName must be a string');
  if (testFile !== undefined && (typeof testFile !== 'string' || !testFile)) throw new Error('testFile must be a nonempty path');
  const root = await realpath(target);
  const identity = await lstat(root, { bigint: true });
  if (!identity.isDirectory()) throw new Error('Target must be a directory');
  let relative;
  if (testFile !== undefined) {
    relative = path.relative(root, path.resolve(root, testFile));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('testFile must be inside target');
  }
  const base = await mkdtemp(path.join(await realpath('/tmp'), 'nightshift-container-'));
  const candidate = path.join(base, 'candidate');
  const runner = path.join(base, 'runner');
  const name = `nightshift-${randomUUID()}`;
  const env = { PATH: '/usr/bin:/bin', HOME: base, DOCKER_CONFIG: path.join(base, 'docker-config') };
  // Docker Desktop for Mac commonly uses a per-user socket. It is used only by
  // the trusted CLI and is never mounted into the candidate container.
  if (process.platform === 'darwin') env.DOCKER_HOST = `unix://${path.join(os.homedir(), '.docker/run/docker.sock')}`;
  let started = false;
  let result;
  const errors = [];
  try {
    // Keep the host-side snapshot private. Docker mounts the candidate and
    // runner directories directly, so the container need not traverse base.
    await mkdir(candidate, { mode: 0o755 });
    await mkdir(runner, { mode: 0o755 });
    await chmod(candidate, 0o755);
    await chmod(runner, 0o755);
    await snapshot(root, candidate, sensitiveValues(), identity, oracle);
    await writeFile(path.join(runner, 'reporter.mjs'), await readFile(REPORTER), { mode: 0o444 });
    await writeFile(path.join(runner, 'bootstrap.cjs'), BOOTSTRAP, { mode: 0o444 });
    await chmod(path.join(runner, 'reporter.mjs'), 0o444);
    await chmod(path.join(runner, 'bootstrap.cjs'), 0o444);
    if (relative) {
      const stat = await lstat(path.join(candidate, relative)).catch(() => null);
      if (!stat?.isFile()) throw new Error('testFile is absent from candidate snapshot');
    }
    const args = ['run', '--rm', '--name', name, '--pull=never', '--network=none', '--read-only',
      '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--memory=512m', '--cpus=1', '--pids-limit=128', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m',
      '--tmpfs=/workspace:rw,exec,nosuid,nodev,uid=65534,gid=65534,mode=0755,size=256m',
      '--mount', `type=bind,src=${candidate},dst=/input,readonly`,
      '--mount', `type=bind,src=${runner},dst=/runner,readonly`, '--workdir=/workspace',
      ...(runIndex === undefined ? [] : ['--env', `NIGHTSHIFT_RUN_INDEX=${runIndex}`]),
      '--entrypoint=/usr/local/bin/node', IMAGE, '/runner/bootstrap.cjs', '--test', '--test-reporter=/runner/reporter.mjs',
      ...(testName === undefined ? [] : [`--test-name-pattern=${testName}`]),
      ...(relative ? [`/workspace/${relative.split(path.sep).join('/')}`] : [])];
    started = true;
    const execution = await run(binary, args, env);
    if (execution.signal) throw new Error(`Docker runner interrupted: ${execution.signal}`);
    // Docker reserves 125-127 for invocation/launch failures.
    if ([125, 126, 127].includes(execution.status)) throw new Error(`Docker runner failed (${execution.status})`);
    result = { ...execution, stdout: mapLocations(execution.stdout, root) };
  } catch (error) {
    errors.push(error);
  }
  try {
    if (started) {
      const cleanup = await run(binary, ['rm', '--force', name], env, 10_000);
      if (cleanup.signal || (cleanup.status !== 0 && !/No such container/i.test(cleanup.stderr))) {
        throw new Error('Docker container cleanup failed');
      }
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    await rm(base, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Container run and cleanup failed');
  return result;
}

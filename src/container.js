import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Official Node image, pinned to an operator-verified multi-architecture digest.
// Operators must provision this exact image locally; the runner never pulls it.
const IMAGE = 'node:22.18.0-bookworm-slim@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e';
const REPORTER = fileURLToPath(new URL('./hunter-reporter.js', import.meta.url));
const LIMIT = 16 * 1024 * 1024;
const TIMEOUT = 60_000;

function excluded(name) {
  return /^(?:\.git(?:config|modules|-credentials)?|\.env(?:\..*)?|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.ssh|\.aws|\.azure|\.docker|\.kube|\.gnupg|credentials?(?:\..*)?|secrets?(?:\..*)?|id_rsa(?:\..*)?|id_ed25519(?:\..*)?)$/i.test(name) ||
    /\.(?:pem|key|p12|pfx|keystore)$/i.test(name);
}

function sensitiveValues() {
  return Object.entries(process.env).filter(([key, value]) =>
    /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|AUTH)/i.test(key) && typeof value === 'string' && value.length > 0)
    .map(([, value]) => Buffer.from(value));
}

async function snapshot(source, destination, secrets) {
  for (const name of await readdir(source)) {
    if (excluded(name)) continue;
    const from = path.join(source, name);
    const to = path.join(destination, name);
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error(`Symlink in candidate snapshot: ${from}`);
    if (info.isDirectory()) {
      await mkdir(to, { mode: 0o755 });
      await snapshot(from, to, secrets);
    } else if (info.isFile()) {
      const file = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const current = await file.stat();
        if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) throw new Error('Candidate changed during snapshot');
        const data = await file.readFile();
        if (secrets.some((secret) => data.includes(secret))) throw new Error('Candidate contains an environment credential');
        await writeFile(to, data, { mode: 0o444, flag: 'wx' });
      } finally { await file.close(); }
    } else throw new Error(`Unsafe file type in candidate snapshot: ${from}`);
  }
}

function run(binary, args, env, timeout = TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { env, encoding: 'utf8', maxBuffer: LIMIT, timeout }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number' && !error.signal) return reject(error);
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

export async function runContainerTests({ target, testName, testFile, runIndex } = {}) {
  const binary = process.env.NIGHTSHIFT_DOCKER_BIN || (process.platform === 'darwin'
    ? '/Applications/Docker.app/Contents/Resources/bin/docker' : '/usr/bin/docker');
  if (!path.isAbsolute(binary) || binary.includes('\0')) throw new Error('NIGHTSHIFT_DOCKER_BIN must be an absolute path');
  if (typeof target !== 'string' || !target) throw new Error('A target directory is required');
  if (runIndex !== undefined && (!Number.isSafeInteger(runIndex) || runIndex < 1)) throw new Error('runIndex must be a positive integer');
  if (testName !== undefined && typeof testName !== 'string') throw new Error('testName must be a string');
  if (testFile !== undefined && (typeof testFile !== 'string' || !testFile)) throw new Error('testFile must be a nonempty path');
  const root = await realpath(target);
  if (!(await lstat(root)).isDirectory()) throw new Error('Target must be a directory');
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
  try {
    await chmod(base, 0o711);
    await mkdir(candidate, { mode: 0o755 });
    await mkdir(runner, { mode: 0o755 });
    await snapshot(root, candidate, sensitiveValues());
    await writeFile(path.join(runner, 'reporter.mjs'), await readFile(REPORTER), { mode: 0o444 });
    if (relative) {
      const stat = await lstat(path.join(candidate, relative)).catch(() => null);
      if (!stat?.isFile()) throw new Error('testFile is absent from candidate snapshot');
    }
    const args = ['run', '--rm', '--name', name, '--pull=never', '--network=none', '--read-only',
      '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--memory=512m', '--cpus=1', '--pids-limit=128', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m',
      '--mount', `type=bind,src=${candidate},dst=/workspace,readonly`,
      '--mount', `type=bind,src=${runner},dst=/runner,readonly`, '--workdir=/workspace',
      ...(runIndex === undefined ? [] : ['--env', `NIGHTSHIFT_RUN_INDEX=${runIndex}`]),
      '--entrypoint=/usr/local/bin/node', IMAGE, '--test', '--test-reporter=/runner/reporter.mjs',
      ...(testName === undefined ? [] : [`--test-name-pattern=${testName}`]),
      ...(relative ? [`/workspace/${relative.split(path.sep).join('/')}`] : [])];
    started = true;
    const result = await run(binary, args, env);
    if (result.signal) throw new Error(`Docker runner interrupted: ${result.signal}`);
    // Docker reserves 125-127 for invocation/launch failures.
    if ([125, 126, 127].includes(result.status)) throw new Error(`Docker runner failed (${result.status}): ${result.stderr}`);
    return { ...result, stdout: mapLocations(result.stdout, root) };
  } finally {
    try {
      if (started) {
        const cleanup = await run(binary, ['rm', '--force', name], env, 10_000);
        if (cleanup.signal || (cleanup.status !== 0 && !/No such container/i.test(cleanup.stderr))) {
          throw new Error(`Docker container cleanup failed: ${cleanup.stderr || cleanup.signal || cleanup.status}`);
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }
}

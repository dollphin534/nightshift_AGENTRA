import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { isolatedEnv, assertNoCredentials } from './credentials.js';

const exec = promisify(execFile);
const defaultGit = async (args, { cwd, signal, token, https }) => {
  assertNoCredentials([args, cwd], [token]);
  const env = { ...isolatedEnv(process.env, [token]), GIT_TERMINAL_PROMPT: '0' };
  // Git hooks run as the host user and inherit the askpass socket. Disable
  // them for every gate operation without overriding configured helpers.
  const configCount = env.GIT_CONFIG_COUNT === undefined ? 0 : Number(env.GIT_CONFIG_COUNT);
  if (!Number.isSafeInteger(configCount) || configCount < 0 || configCount > 1024) throw new Error('Invalid Git configuration environment');
  env.GIT_CONFIG_COUNT = String(configCount + 1);
  env[`GIT_CONFIG_KEY_${configCount}`] = 'core.hooksPath';
  env[`GIT_CONFIG_VALUE_${configCount}`] = '/dev/null';
  const run = async () => (await exec('git', args, { cwd, signal, env, maxBuffer: 1024 * 1024 })).stdout.trim();
  if (!https || (args[0] !== 'push' && args[0] !== 'ls-remote')) return run();

  // Git tries its configured credential helpers first. If they provide no
  // credentials, askpass supplies the token once over a private local socket.
  // Git and its hooks inherit neither the token nor an authorization header.
  // Unix socket paths are short (notably on macOS). A long TMPDIR can cause
  // listen to truncate the path, leaving chmod and askpass targeting no socket.
  const systemTmp = path.resolve(tmpdir());
  const tempRoot = Buffer.byteLength(path.join(systemTmp, 'gate-auth-XXXXXXXX', 's')) < 100 ? systemTmp : '/tmp';
  const dir = await mkdtemp(path.join(tempRoot, 'gate-auth-'));
  const socketPath = path.join(dir, 's');
  const wrapper = path.join(dir, 'askpass');
  const connections = new Set();
  let served = false;
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    socket.on('error', () => {});
    if (served) { socket.destroy(); return; }
    served = true;
    socket.end(`${token}\n`);
    server.close();
  });
  try {
    await writeFile(wrapper, '#!/bin/sh\nexec "$NIGHTSHIFT_GATE_NODE" "$NIGHTSHIFT_GATE_HELPER" "$@"\n', { mode: 0o700 });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
    Object.assign(env, {
      GIT_ASKPASS: wrapper,
      NIGHTSHIFT_GATE_SOCKET: socketPath,
      NIGHTSHIFT_GATE_NODE: process.execPath,
      NIGHTSHIFT_GATE_HELPER: fileURLToPath(new URL('./git-askpass.cjs', import.meta.url)),
    });
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_TRACE') || key === 'GIT_CURL_VERBOSE' || key === 'NODE_DEBUG') delete env[key];
    }
    return await run();
  } finally {
    for (const socket of connections) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
};
const defaultSleep = (ms, { signal }) => delay(ms, undefined, { signal });

// Use the SonarCloud PR entry's status and analyzed commit together; never use
// the project's main-branch gate as a substitute for missing PR data.
export async function gatekeeper({ branch, commit, owner = process.env.GITHUB_OWNER,
  repo = process.env.GITHUB_REPO, base = process.env.GITHUB_BASE || 'main',
  githubToken = process.env.GITHUB_TOKEN, sonarToken = process.env.SONAR_TOKEN,
  sonarProject = process.env.SONAR_PROJECT_KEY || 'dollphin534_nightshift_AGENTRA', cwd = process.cwd(),
  timeoutMs = process.env.GATEKEEPER_TIMEOUT_MS ?? 300000,
  pollIntervalMs = process.env.GATEKEEPER_POLL_INTERVAL_MS ?? 5000,
  git = defaultGit, fetch = globalThis.fetch, sleep = defaultSleep,
} = {}) {
  let prUrl = null;
  let stage = 'repository validation';
  const result = (verdict, reason) => ({ verdict, reason, prUrl });
  // Never include error messages, stderr, URLs or arbitrary error properties.
  const classification = (error) => {
    if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599) {
      return `HTTP ${error.status}`;
    }
    switch (error?.code || error?.cause?.code) {
      case 'ENOENT': return 'required executable or path not found';
      case 'EACCES': case 'EPERM': return 'permission denied';
      case 'ENOTFOUND': case 'EAI_AGAIN': return 'DNS lookup failed';
      case 'ECONNREFUSED': case 'ECONNRESET': case 'ETIMEDOUT': return 'network connection failed';
      default: return 'operation failed';
    }
  };
  timeoutMs = Number(timeoutMs);
  pollIntervalMs = Number(pollIntervalMs);
  if (!/^[0-9a-f]{40}$/i.test(commit || '') || typeof branch !== 'string' ||
      !/^nightshift\/fix-[0-9a-f]{64}(?:-[0-9a-f]{16})?$/i.test(branch) ||
      typeof base !== 'string' || !base || branch === base ||
      !/^[A-Za-z0-9_.-]+$/.test(owner || '') || !/^[A-Za-z0-9_.-]+$/.test(repo || '') ||
      !githubToken || !sonarToken || !sonarProject ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647 ||
      !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0 || pollIntervalMs > 2147483647) {
    return result('unavailable', 'Invalid or missing gatekeeper configuration');
  }
  try { assertNoCredentials([branch, commit, owner, repo, base, sonarProject, cwd], [githubToken, sonarToken]); }
  catch { return result('unavailable', 'Sensitive configuration cannot be used as an identifier'); }
  commit = commit.toLowerCase();
  const controller = new AbortController();
  let expired = false;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; controller.abort(); reject(new Error('deadline')); }, timeoutMs);
  });
  const options = { cwd, signal: controller.signal, token: githubToken };
  const ghRoot = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${githubToken}`,
    'X-GitHub-Api-Version': '2022-11-28' };
  async function runGit(args) {
    controller.signal.throwIfAborted();
    const value = await git(args, options);
    controller.signal.throwIfAborted();
    return value;
  }
  async function request(url, init = {}) {
    controller.signal.throwIfAborted();
    const response = await fetch(url, { ...init, signal: controller.signal });
    controller.signal.throwIfAborted();
    if (!response.ok) { const error = new Error('HTTP error'); error.status = response.status; throw error; }
    const body = await response.json();
    controller.signal.throwIfAborted();
    return body;
  }
  async function listPRs() {
    stage = 'PR lookup';
    const matches = [];
    for (let page = 1; page <= 100; page++) {
      const query = new URLSearchParams({ state: 'all', head: `${owner}:${branch}`, base, per_page: '100', page: String(page) });
      const list = await request(`${ghRoot}/pulls?${query}`, { headers });
      if (!Array.isArray(list)) throw new Error('Invalid PR list');
      matches.push(...list);
      if (list.length < 100) return matches;
    }
    throw new Error('PR list too large');
  }
  function isOurPR(pr) {
    return pr?.head?.ref === branch && pr.base?.ref === base &&
      pr.head?.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase() &&
      pr.base?.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase() &&
      Number.isSafeInteger(pr.number) && pr.number > 0;
  }
  async function run() {
    await runGit(['check-ref-format', `refs/heads/${branch}`]);
    await runGit(['check-ref-format', `refs/heads/${base}`]);
    const local = await runGit(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
    if (local.toLowerCase() !== commit) return result('failed', 'Local branch does not match candidate commit');
    const remote = await runGit(['remote', 'get-url', '--push', '--all', 'origin']);
    const expected = `${owner}/${repo}`.toLowerCase();
    const remoteMatch = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^?#]+?)(?:\.git)?\/?$/i.exec(remote);
    if (remote.includes('\n') || !remoteMatch || remoteMatch[1].toLowerCase() !== expected) return result('failed', 'Origin is not the configured GitHub repository');
    options.https = /^https:\/\//i.test(remote);
    const ref = `refs/heads/${branch}`;
    stage = 'git authentication';
    const existingRemote = await runGit(['ls-remote', '--heads', remote, ref]);
    if (existingRemote) {
      const [sha, remoteRef, ...extra] = existingRemote.split(/\s+/);
      if (extra.length || remoteRef !== ref || sha.toLowerCase() !== commit) {
        return result('failed', 'Remote candidate branch does not match candidate commit');
      }
    } else {
      stage = 'branch push';
      // An empty expected value makes this a create-only update. In particular,
      // reject even a fast-forward if another writer created the ref after our
      // ls-remote. The lease cannot authorize updating an existing ref.
      await runGit(['push', `--force-with-lease=${ref}:`, 'origin', `${commit}:${ref}`]);
    }
    let prs = (await listPRs()).filter(isOurPR);
    if (prs.length > 1) return result('unavailable', 'Multiple matching pull requests');
    if (!prs.length) {
      try {
        stage = 'PR creation';
        const created = await request(`${ghRoot}/pulls`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `Night Shift: ${branch}`, head: branch, base }) });
        if (!isOurPR(created) || created.state !== 'open') throw new Error('Invalid created PR');
        prs = [created];
      } catch (error) {
        // A concurrent worker or a crash after creation may have won the race.
        if (error.status !== 422) throw error;
        prs = (await listPRs()).filter(isOurPR);
        if (prs.length !== 1) { stage = 'PR creation'; throw error; }
      }
    }
    const number = prs[0].number;
    prUrl = `https://github.com/${owner}/${repo}/pull/${number}`;
    if (prs[0].state !== 'open') return result('unavailable', 'Existing pull request is not open');
    const verifyHead = async () => {
      stage = 'PR lookup';
      const current = await request(`${ghRoot}/pulls/${number}`, { headers });
      return isOurPR(current) && current.state === 'open' && current.number === number && current.head.sha?.toLowerCase() === commit;
    };
    if (!await verifyHead()) return result('failed', 'Pull request head does not match candidate commit');
    const sonarUrl = new URL('https://sonarcloud.io/api/project_pull_requests/list');
    sonarUrl.searchParams.set('project', sonarProject);
    const sonarHeaders = { Authorization: `Bearer ${sonarToken}` };
    for (;;) {
      stage = 'SonarCloud API lookup';
      const data = await request(sonarUrl.toString(), { headers: sonarHeaders });
      if (!Array.isArray(data.pullRequests)) return result('unavailable', 'Invalid SonarCloud pull request response');
      const entries = data.pullRequests.filter((item) => item.key === String(number));
      if (entries.length > 1) return result('unavailable', 'Ambiguous SonarCloud pull request');
      const entry = entries[0];
      if (entry && entry.branch === branch && entry.base === base && entry.commit?.sha?.toLowerCase() === commit) {
        const status = entry.status?.qualityGateStatus;
        if (status === 'OK') {
          if (!await verifyHead()) return result('failed', 'Pull request head changed during analysis');
          return result('passed', 'SonarCloud quality gate passed for candidate commit');
        }
        if (status === 'ERROR' || status === 'WARN') return result('failed', 'SonarCloud quality gate did not pass for candidate commit');
        if (status && status !== 'PENDING') return result('unavailable', 'SonarCloud quality gate status unavailable');
      }
      await sleep(pollIntervalMs, { signal: controller.signal });
    }
  }
  try {
    return await Promise.race([run(), timeout]);
  } catch (error) {
    return expired ? result('timed_out', `Gatekeeper timed out during ${stage}`)
      : result('unavailable', `Gatekeeper ${stage}: ${classification(error)}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

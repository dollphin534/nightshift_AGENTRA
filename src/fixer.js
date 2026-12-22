import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv, assertNoCredentials, redactCredentials } from './credentials.js';

const exec = promisify(execFile);
const promptFile = fileURLToPath(new URL('../tirion/fix-prompt.md', import.meta.url));
const git = (cwd, args) => {
  assertNoCredentials([cwd, ...args]);
  return exec('git', ['-C', cwd, ...args], { env: isolatedEnv(), maxBuffer: 32 * 1024 * 1024 });
};
const inside = (relative) => relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);

// Resolve existing ancestors too, so a not-yet-created runs directory cannot
// reach the target through a symlink.
async function resolveFuturePath(file) {
  try { return await realpath(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    return path.join(await resolveFuturePath(parent), path.basename(file));
  }
}

async function saveDiff(repo, branch, diffPath) {
  const { stdout } = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--binary', `${branch}^`, branch, '--']);
  if (!stdout) throw new Error('Fix commit has no changes');
  assertNoCredentials(stdout);
  const temporary = `${diffPath}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, stdout);
    await rename(temporary, diffPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

// A commit marker and its parent identify completed work even if the process died
// between committing and saving its result. Never reset or remove existing refs.
async function completedBranch(repo, prefix, base, marker) {
  const { stdout } = await git(repo, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${prefix}*`]);
  for (const branch of stdout.split('\n').filter(Boolean)) {
    if (branch !== prefix && !branch.startsWith(`${prefix}-`)) continue;
    const { stdout: details } = await git(repo, ['show', '-s', '--format=%P%n%B', branch]);
    const [parents, ...message] = details.trimEnd().split('\n');
    if (parents === base && message.join('\n').split('\n').includes(marker)) return branch;
  }
  return null;
}

export async function runFixer({ test, finding, diagnosis, attempt, cycle,
  runId = process.env.RUN_ID || 'nightly', runsDir = process.env.RUNS_DIR || 'runs',
  targetDir = process.env.TARGET_DIR || './target', timeout = 300000 } = {}) {
  const result = { test: typeof test === 'string' ? test : null, branch: null, diffPath: null, ok: false, notes: '' };
  let scratch;
  let worktree;
  let added = false;
  let repo;
  try {
    if (typeof test !== 'string' || !test.trim() || typeof finding?.file !== 'string' || !finding.file.trim() ||
        typeof diagnosis?.notes !== 'string' || !runsDir || !Number.isFinite(timeout) || timeout <= 0) {
      throw new Error('test, finding.file, diagnosis.notes, runsDir and a positive timeout are required');
    }
    assertNoCredentials([test, finding.file, diagnosis.notes, runId, runsDir, targetDir]);
    const target = await realpath(path.resolve(targetDir));
    const file = await realpath(path.resolve(target, finding.file));
    const relativeFile = path.relative(target, file);
    if (!inside(relativeFile)) throw new Error('Test file must be inside the target directory');
    repo = await realpath((await git(target, ['rev-parse', '--show-toplevel'])).stdout.trim());
    const targetRelative = path.relative(repo, target);
    if (targetRelative && !inside(targetRelative)) throw new Error('Target directory must be inside the repository');
    const base = (await git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim();
    const id = createHash('sha256').update(JSON.stringify([runId, test, relativeFile, cycle, attempt, targetRelative, base])).digest('hex');
    const prefix = `nightshift/fix-${id}`;
    const marker = `Nightshift-Fix: ${id}`;
    const absoluteRuns = await resolveFuturePath(path.resolve(runsDir));
    const runsRelative = path.relative(target, absoluteRuns);
    if (!runsRelative || inside(runsRelative)) throw new Error('runsDir must be outside the target directory');
    await mkdir(absoluteRuns, { recursive: true });
    assertNoCredentials([repo, target, file, absoluteRuns, prefix]);
    result.diffPath = path.join(absoluteRuns, `fix-${id}.diff`);
    assertNoCredentials(result.diffPath);
    let branch = await completedBranch(repo, prefix, base, marker);
    if (branch) {
      await saveDiff(repo, branch, result.diffPath);
      return { ...result, branch, ok: true, notes: 'Recovered completed fix commit.' };
    }

    scratch = await mkdtemp(path.join(tmpdir(), 'nightshift-fixer-'));
    worktree = path.join(scratch, 'worktree');
    // A concurrent invocation or an interrupted attempt may already own the
    // deterministic name. A random suffix avoids touching that ref/worktree.
    for (let n = 0; ; n++) {
      branch = n ? `${prefix}-${randomBytes(8).toString('hex')}` : prefix;
      try {
        await git(repo, ['worktree', 'add', '-b', branch, '--', worktree, base]);
        added = true;
        break;
      } catch (error) {
        const exists = await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
        if (!exists || n >= 10) throw error;
      }
    }
    const cwd = path.join(worktree, targetRelative);
    const instructions = await readFile(promptFile, 'utf8');
    const prompt = `${instructions}\nTARGET DIRECTORY: ${cwd}\nTEST NAME: ${test}\nTEST FILE: ${relativeFile}\n\nDIAGNOSIS:\n${diagnosis.notes}\n\nModify only files inside the target directory. Do not commit changes.`;
    try {
      assertNoCredentials([process.env.TIRION_BIN, prompt, cwd]);
      await exec(process.env.TIRION_BIN || 'tirion', ['--prompt', prompt, '--timeout', String(Math.ceil(timeout / 1000))],
        { cwd, env: isolatedEnv(), timeout: timeout + 1000, maxBuffer: 32 * 1024 * 1024 });
    } catch (error) {
      if (error.killed || error.signal || error.code === 143) throw new Error('Tirion timed out or was interrupted');
      throw new Error(`Tirion failed (exit ${error.code ?? 'unknown'}): ${String(error.stderr || '').trim()}`);
    }
    if ((await git(worktree, ['rev-parse', 'HEAD'])).stdout.trim() !== base) throw new Error('Tirion changed the worktree HEAD');
    await git(worktree, ['reset', '--mixed', base]);
    // Include out-of-target changes so the guard can reject them rather than hide them.
    await git(worktree, ['add', '-A', '--', '.']);
    const changed = await git(worktree, ['diff', '--cached', '--name-only']);
    if (!changed.stdout.trim()) throw new Error('Tirion completed but produced no changes');
    assertNoCredentials((await git(worktree, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary'])).stdout);
    await git(worktree, ['-c', 'user.name=Nightshift', '-c', 'user.email=nightshift@localhost',
      'commit', '-m', 'Nightshift fix', '-m', marker]);
    await saveDiff(repo, branch, result.diffPath);
    result.branch = branch;
    result.ok = true;
    result.notes = 'Fix committed in an isolated worktree.';
  } catch (error) {
    result.test = typeof result.test === 'string' ? redactCredentials(result.test) : result.test;
    if (result.branch) result.branch = redactCredentials(result.branch);
    if (result.diffPath) result.diffPath = redactCredentials(result.diffPath);
    result.notes = redactCredentials(error.stderr || error.message || error).trim();
  } finally {
    let safeToRemoveScratch = !added;
    if (added) {
      try { await git(repo, ['worktree', 'remove', '--force', '--', worktree]); safeToRemoveScratch = true; }
      catch (error) { result.ok = false; result.notes += `; worktree cleanup failed: ${redactCredentials(error.message)}`; }
    }
    if (scratch && safeToRemoveScratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
  return result;
}

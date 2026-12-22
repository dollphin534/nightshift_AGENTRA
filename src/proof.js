import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseResults } from './hunter.js';
import { isolatedEnv, assertNoCredentials, redactCredentials } from './credentials.js';

import { runContainerTests } from './container.js';

function command(program, args, cwd, env = process.env) {
  assertNoCredentials([program, args, cwd]);
  const childEnv = isolatedEnv(env);
  // A checkout must not run configured hooks, filesystem monitors or global
  // filters against candidate-controlled content on the host.
  for (const key of Object.keys(childEnv)) if (key.startsWith('GIT_CONFIG_')) delete childEnv[key];
  Object.assign(childEnv, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false' });
  return new Promise((resolve, reject) => {
    execFile(program, args, { cwd, env: childEnv, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number' && !error.signal) return reject(new Error(redactCredentials(error.message)));
      resolve({ status: error ? error.code : 0, signal: error?.signal, stdout, stderr: redactCredentials(stderr) });
    });
  });
}

// A finding's file is resolved relative to TARGET_DIR and mapped into the worktree.
export async function proveFix({ test, branch, runs = 20 } = {}, runner = runContainerTests) {
  const name = typeof test === 'string' ? test : test?.test;
  const file = typeof test === 'object' && test !== null ? test.file : null;
  if (typeof name !== 'string' || !name.trim()) throw new Error('test must not be empty');
  if (file != null && (typeof file !== 'string' || !file.trim())) throw new Error('test file must be a nonempty path');
  if (typeof branch !== 'string' || !branch.trim() || branch.startsWith('-')) throw new Error('branch must not be empty or start with -');
  runs = Number(runs);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('runs must be a positive integer');
  const target = path.resolve(process.env.TARGET_DIR || './target');
  assertNoCredentials([name, file, branch, target]);
  const relativeFile = file == null ? null : path.relative(target, path.resolve(target, file));
  if (relativeFile !== null && (!relativeFile || relativeFile === '..' || relativeFile.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFile))) {
    throw new Error('test file must be inside TARGET_DIR');
  }
  const rootResult = await command('git', ['rev-parse', '--show-toplevel'], target);
  if (rootResult.status !== 0) throw new Error(`Cannot find target repository: ${rootResult.stderr}`);
  // Local clean/smudge/process filters could execute host commands during a
  // checkout. Refuse them instead of trusting candidate-controlled attributes.
  const filters = await command('git', ['config', '--local', '--includes', '--name-only', '--get-regexp', '^filter\\.'], target);
  if (filters.status !== 1 || filters.stdout.trim()) throw new Error('Proof requires a repository without local Git filters');
  const targetRelative = path.relative(rootResult.stdout.trim(), target);
  const directory = await mkdtemp(path.join(tmpdir(), 'nightshift-proof-'));
  const worktree = path.join(directory, 'worktree');
  let addAttempted = false;
  let added = false;
  let failure;
  let failed = false;
  let proof;
  try {
    addAttempted = true;
    const add = await command('git', ['worktree', 'add', '--detach', '--', worktree, branch], target);
    if (add.status !== 0) throw new Error(`Could not create proof worktree: ${add.stderr || add.signal || add.status}`);
    added = true;
    const cwd = path.join(worktree, targetRelative);
    let failures = 0;
    for (let run = 0; run < runs; run++) {
      const result = await runner({ target: cwd, testName: name,
        testFile: relativeFile === null ? undefined : path.join(cwd, relativeFile), runIndex: run + 1 });
      if (result.signal || (result.status !== 0 && result.status !== 1)) throw new Error(`Test runner failed: ${redactCredentials(result.stderr || result.signal || result.status)}`);
      assertNoCredentials(result.stdout);
      const outcomes = parseResults(result.stdout).filter((outcome) => outcome.test === name);
      if (!outcomes.length) throw new Error(`No result for test: ${name}`);
      if (result.status !== 0 && outcomes.every((outcome) => outcome.passed)) throw new Error('Test runner failed outside selected test');
      if (outcomes.some((outcome) => !outcome.passed)) failures++;
    }
    proof = { runs, failures };
  } catch (error) {
    failed = true;
    failure = error instanceof Error ? error : new Error('Proof failed', { cause: error });
  }

  let cleanupError;
  if (addAttempted) {
    try {
      const remove = await command('git', ['worktree', 'remove', '--force', '--', worktree], target);
      if (added && remove.status !== 0) cleanupError = new Error(`Could not remove proof worktree: ${remove.stderr || remove.signal || remove.status}`);
    } catch (error) {
      if (added) cleanupError = error instanceof Error ? error : new Error('Worktree removal failed', { cause: error });
    }
  }
  try { await rm(directory, { recursive: true, force: true }); }
  catch (error) {
    const removalError = error instanceof Error ? error : new Error('Scratch removal failed', { cause: error });
    cleanupError = cleanupError ? new AggregateError([cleanupError, removalError], 'Proof cleanup failed') : removalError;
  }
  if (failed && cleanupError) throw new AggregateError([failure, cleanupError], 'Proof and cleanup failed');
  if (cleanupError) throw cleanupError;
  if (failed) throw failure;
  return proof;
}

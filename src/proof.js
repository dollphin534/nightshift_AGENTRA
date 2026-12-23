import { realpath as proofRealpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseResults } from './hunter.js';
import { isolatedEnv, assertNoCredentials, redactCredentials } from './credentials.js';

import { runContainerTests } from './container.js';
import { validateSetupOrderOriginal } from './oracle.js';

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
  const pattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const target = path.resolve(process.env.TARGET_DIR || './target');
  assertNoCredentials([name, file, branch, target]);
  const relativeFile = file == null ? null : path.relative(target, path.resolve(target, file));
  if (runner === runContainerTests && (name !== 'setup precedes the order-dependent check' || relativeFile?.split(path.sep).join('/') !== 'test/example.test.js')) {
    throw new Error('Proof unavailable: no authenticated oracle for selected test');
  }
  if (relativeFile !== null && (!relativeFile || relativeFile === '..' || relativeFile.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFile))) {
    throw new Error('test file must be inside TARGET_DIR');
  }
  const rootResult = await command('git', ['rev-parse', '--show-toplevel'], target);
  if (rootResult.status !== 0) throw new Error(`Cannot find target repository: ${rootResult.stderr}`);
  // Local clean/smudge/process filters could execute host commands during a
  // checkout. Refuse them instead of trusting candidate-controlled attributes.
  const filters = await command('git', ['config', '--local', '--includes', '--name-only', '--get-regexp', '^filter\\.'], target);
  if (filters.status !== 1 || filters.stdout.trim()) throw new Error('Proof requires a repository without local Git filters');
  const targetRelative = path.relative(
    await proofRealpath(rootResult.stdout.trim()),
    await proofRealpath(target)
  );
  if (targetRelative === '..' ||
      targetRelative.startsWith('..' + path.sep) ||
      path.isAbsolute(targetRelative)) {
    throw new Error('Oracle target is outside repository');
  }
  let checkedCandidate;
  if (runner === runContainerTests) {
    const base = await command('git', ['rev-parse', '--verify', 'HEAD^{commit}'], target);
    const candidate = await command('git', ['rev-parse', '--verify', `${branch}^{commit}`], target);
    if (base.status !== 0 || candidate.status !== 0) throw new Error('Oracle cannot resolve commits');
    checkedCandidate = candidate.stdout.trim();
    const parents = await command('git', ['rev-list', '--parents', '-n', '1', candidate.stdout.trim()], target);
    const lineage = parents.stdout.trim().split(/\s+/);
    if (parents.status !== 0 || lineage.length !== 2 || lineage[1] !== base.stdout.trim()) throw new Error('Oracle requires a candidate directly based on HEAD');
    const prefix = targetRelative ? `${targetRelative.split(path.sep).join('/')}/` : '';
    const names = ['package.json', 'src/helpers.js', 'test/example.test.js'];
    const tree = await command('git', ['ls-tree', '-r', '-z', base.stdout.trim(), '--', targetRelative || '.'], rootResult.stdout.trim());
    const entries = tree.stdout.split('\0').filter(Boolean).sort();
    if (tree.status !== 0 || entries.length !== names.length) throw new Error('Oracle original tree does not match');
    const original = [{ path: 'src', type: 'directory' }, { path: 'test', type: 'directory' }];
    for (const name of names) {
      const suffix = `\t${prefix}${name}`;
      const entry = entries.find((item) => item.endsWith(suffix));
      if (!entry || !/^100644 blob [0-9a-f]{40,64}\t/.test(entry)) throw new Error('Oracle original tree does not match');
      const blob = await command('git', ['show', `${base.stdout.trim()}:${prefix}${name}`], target);
      if (blob.status !== 0) throw new Error('Oracle original tree does not match');
      original.push({ path: name, type: 'file', executable: false, data: Buffer.from(blob.stdout) });
    }
    validateSetupOrderOriginal(original);
  }
  const directory = await mkdtemp(path.join(tmpdir(), 'nightshift-proof-'));
  const worktree = path.join(directory, 'worktree');
  let addAttempted = false;
  let added = false;
  let failure;
  let failed = false;
  let proof;
  try {
    addAttempted = true;
    // The detached worktree must use the object whose lineage was validated,
    // not a branch name that can change between validation and checkout.
    const add = await command('git', ['worktree', 'add', '--detach', '--', worktree, checkedCandidate || branch], target);
    if (add.status !== 0) throw new Error(`Could not create proof worktree: ${add.stderr || add.signal || add.status}`);
    added = true;
    const cwd = path.join(worktree, targetRelative);
    let failures = 0;
    for (let run = 0; run < runs; run++) {
      const result = await runner({ target: cwd, testName: pattern,
        testFile: relativeFile === null ? undefined : path.join(cwd, relativeFile), runIndex: run + 1,
        ...(runner === runContainerTests ? { oracle: { test: name, file: relativeFile?.split(path.sep).join('/') } } : {}) });
      if (result.signal || (result.status !== 0 && result.status !== 1)) throw new Error(`Test runner failed: ${redactCredentials(result.stderr || result.signal || result.status)}`);
      assertNoCredentials(result.stdout);
      const events = parseResults(result.stdout);
      if (runner === runContainerTests) {
        const observed = events.filter((outcome) => ['setup', 'check', name].includes(outcome.test));
        const expected = ['setup', 'check', name];
        if (observed.length !== expected.length || observed.some((outcome, index) =>
          outcome.test !== expected[index] || !outcome.passed || outcome.file !== path.join(cwd, relativeFile))) {
          throw new Error('Oracle did not observe the required setup, check and selected test');
        }
      }
      const outcomes = events.filter((outcome) => outcome.test === name);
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

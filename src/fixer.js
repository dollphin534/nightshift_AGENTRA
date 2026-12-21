import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runGuard } from './guard.js';

const execFileAsync = promisify(execFile);

async function git(directory, args) {
  return execFileAsync('git', ['-C', directory, ...args], {
    maxBuffer: 10 * 1024 * 1024
  });
}

export async function runFixer({
  testName,
  filePath,
  diagnosis,
  targetDir,
  runsDir = 'runs',
  timeout = 300000
}) {
  if (!testName || !filePath || !diagnosis || !targetDir) {
    throw new Error(
      'testName, filePath, diagnosis and targetDir are required'
    );
  }

  const absoluteTarget = path.resolve(targetDir);
  const absoluteRuns = path.resolve(runsDir);

  const safeName = testName
    .replace(/[^a-z0-9_-]/gi, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);

  const branchName = `night/${safeName}`;
  const worktreePath = path.resolve(
    path.dirname(absoluteTarget),
    `.nightshift-worktrees/${safeName}`
  );

  const diffPath = path.join(absoluteRuns, `${safeName}.diff`);
  const promptPath = path.resolve('tirion/fix-prompt.md');

  await mkdir(absoluteRuns, { recursive: true });

  const result = {
    branchName,
    worktreePath,
    diffPath,
    ok: false,
    targetedTestsPassed: false,
    fullTestsPassed: false,
    notes: ''
  };

  try {
    const { stdout: repoRootOutput } = await git(
      absoluteTarget,
      ['rev-parse', '--show-toplevel']
    );

    const repoRoot = repoRootOutput.trim();
    const targetRelative = path.relative(repoRoot, absoluteTarget);

    if (
      targetRelative.startsWith('..') ||
      path.isAbsolute(targetRelative)
    ) {
      throw new Error('Target folder must be inside the Git repository');
    }

    const { stdout: branchOutput } = await git(
      repoRoot,
      ['branch', '--list', branchName]
    );

    if (branchOutput.trim()) {
      throw new Error(`Branch already exists: ${branchName}`);
    }

    await mkdir(path.dirname(worktreePath), { recursive: true });

    await git(repoRoot, [
      'worktree',
      'add',
      '-b',
      branchName,
      worktreePath,
      'HEAD'
    ]);

    const worktreeTarget = path.join(worktreePath, targetRelative);

    const absoluteTestFile = path.resolve(worktreeTarget, filePath);
    const testRelative = path.relative(worktreeTarget, absoluteTestFile);

    if (
      testRelative.startsWith('..') ||
      path.isAbsolute(testRelative)
    ) {
      throw new Error('Test file must be inside the target folder');
    }

    const instructions = await readFile(promptPath, 'utf8');

    const fullPrompt = `${instructions}

TARGET DIRECTORY: ${worktreeTarget}
TEST NAME: ${testName}
TEST FILE: ${testRelative}

DIAGNOSIS:
${diagnosis}

Modify only files inside the target directory.
Fix the root cause without weakening or removing tests.
Do not create files outside the target directory.`;

    await execFileAsync(
      'tirion',
      [
        '-C', worktreeTarget,
        '--prompt', fullPrompt,
        '--timeout', String(Math.floor(timeout / 1000))
      ],
      {
        timeout: timeout + 10000,
        maxBuffer: 10 * 1024 * 1024
      }
    );

    // Include newly created files in the diff.
    await git(worktreePath, ['add', '-N', '--', '.']);

    const { stdout: diff } = await git(
      worktreePath,
      ['diff', 'HEAD', '--binary']
    );

    const { stdout: status } = await git(
      worktreePath,
      ['status', '--short']
    );

    await writeFile(diffPath, diff, 'utf8');

    result.notes = status.trim();

    if (!diff.trim()) {
      throw new Error('Tirion completed but produced no changes');
    }

    // Inspect Tirion's changes before running or accepting the fix.
    const guardResult = runGuard({ diff });
    result.guard = guardResult;

    if (!guardResult.ok) {
      result.ok = false;
      result.notes = 'Guard rejected the proposed changes.';
      return result;
    }

    // Run only the requested test first.
    const escapedName = testName.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&'
    );

    try {
      await execFileAsync(
        'node',
        [
          '--test',
          '--test-name-pattern',
          escapedName,
          testRelative
        ],
        {
          cwd: worktreeTarget,
          timeout: 60000,
          maxBuffer: 10 * 1024 * 1024
        }
      );

      result.targetedTestsPassed = true;
    } catch (error) {
      result.targetedTestError =
        error.stderr || error.stdout || error.message;
    }

    // Run the complete test suite as a separate check.
    try {
      await execFileAsync(
        'node',
        ['--test'],
        {
          cwd: worktreeTarget,
          timeout: 60000,
          maxBuffer: 10 * 1024 * 1024
        }
      );

      result.fullTestsPassed = true;
    } catch (error) {
      result.fullTestError =
        error.stderr || error.stdout || error.message;
    }

    result.ok = result.targetedTestsPassed && result.fullTestsPassed;

    if (result.ok && result.fullTestsPassed) {
      result.notes = 'Targeted test and full test suite passed.';
    } else if (result.ok) {
      result.notes =
        'Targeted test passed, but the full test suite has failures.';
    } else {
      result.notes =
        'The targeted test did not pass. Review the saved diff.';
    }

    return result;
  } catch (error) {
    result.notes = error.stderr || error.message;
    return result;
  }
}

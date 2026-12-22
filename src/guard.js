import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isolatedEnv, assertNoCredentials, redactCredentials } from './credentials.js';

const exec = promisify(execFile);
async function git(cwd, ...args) {
  assertNoCredentials([cwd, ...args]);
  const { stdout } = await exec('git', ['-C', cwd, ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...isolatedEnv(), GIT_PAGER: 'cat', GIT_EXTERNAL_DIFF: '' },
  });
  assertNoCredentials(stdout);
  return stdout;
}
function inside(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
function isTestFile(file, findingFile, target) {
  const normalized = file.replaceAll('\\', '/');
  const selected = typeof findingFile === 'string' ? path.resolve(target, findingFile) : null;
  return (selected !== null && path.resolve(target, file) === selected) ||
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)/i.test(normalized) ||
    /(?:^|[._-])(?:test|spec)\.[^/]+$/i.test(normalized);
}

// Recognize only a direct selection of one unchanged permutation of identifiers.
// Calls, property access, unequal arrays, and additional edits stay rejected.
function fixedOrdering(removed, added) {
  if (removed.length !== 1 || added.length !== 1) return false;
  const ids = '[A-Za-z_$][\\w$]*(?:\\s*,\\s*[A-Za-z_$][\\w$]*)*';
  const random = new RegExp(`^\\s*(const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*Math\\.random\\(\\)\\s*<\\s*(?:0(?:\\.\\d+)?|1(?:\\.0+)?)\\s*\\?\\s*\\[(${ids})\\]\\s*:\\s*\\[(${ids})\\]\\s*;?\\s*$`);
  const fixed = new RegExp(`^\\s*(const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*\\[(${ids})\\]\\s*;?\\s*$`);
  const before = random.exec(removed[0]);
  const after = fixed.exec(added[0]);
  if (!before || !after || before[1] !== after[1] || before[2] !== after[2]) return false;
  const list = (text) => text.split(',').map((item) => item.trim());
  const first = list(before[3]);
  const second = list(before[4]);
  const chosen = list(after[3]);
  const same = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return same([...first].sort(compare), [...second].sort(compare)) && (same(first, chosen) || same(second, chosen));
}

// Deliberately conservative: this is a heuristic screen, not semantic proof.
function suspicious(patch, testFile) {
  const lines = patch.split('\n');
  const added = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1));
  const removed = lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).map((line) => line.slice(1));
  const additions = added.join('\n');
  // Restrict operand recognition to simple identifiers and literals on one line.
  // This is a bounded heuristic, not a JavaScript expression parser.
  const identicalAssertion = /\bassert\.(?:equal|strictEqual)[ \t]*\([ \t]*([A-Za-z_$][\w$]{0,127}|[0-9]{1,128}|"[^"\r\n\\]{0,128}"|'[^'\r\n\\]{0,128}')[ \t]*,[ \t]*\1[ \t]*[,)]/;
  if (added.some((line) => /\bassert\.ok[ \t]*\([ \t]*true[ \t]*[,)]/.test(line) || identicalAssertion.test(line))) return 'Potentially weakened assertion';
  if (/\b(?:test|it|describe|suite)\s*\.\s*(?:skip|todo|only)\b|\.\s*(?:skip|todo)\s*\(|\b(?:x(?:test|it|describe)|f(?:test|it|describe))\s*\(|\b(?:skip|todo)\s*:\s*(?!false\b)|\{\s*(?:skip|todo)\s*[,}]/i.test(additions)) return 'Skipped, focused or TODO tests';
  if (/\b(?:retries?|retrying|reruns?|repeatEach|flakyRetry)\b|\.retry\s*\(/i.test(additions)) return 'Retry or rerun workaround';
  if (/\b(?:timeout\w*|testTimeout\w*|setTimeout)\s*(?:\(|:|=)|\b(?:delay|sleep|wait)\s*\(\s*\d|\.setTimeout\s*\(/i.test(additions)) return 'Timeout change requires review';
  if (testFile) {
    if (/\b(?:for|while|do)\s*(?:\(|\{)/.test(additions)) return 'Retry or loop in test requires review';
    const deletions = removed.join('\n');
    if (/\b(?:assert(?:ion)?|expect|should|verify|snapshot|throws|rejects|fail)\b|\b(?:test|it|describe|suite)\s*(?:\.|\()/i.test(deletions)) return 'Removed or changed test or assertion';
    if (/\b(?:return|throw|if|else|switch|case|for|while|catch)\b/.test(deletions) || /\breturn\s*(?:;|$)/m.test(additions)) return 'Test control flow changed';
    // Only narrowly recognizable nondeterministic setup lines are replaceable.
    if (!fixedOrdering(removed, added) && removed.some((line) => line.trim() && !/^\s*(?:const|let|var)\s+\w+\s*=\s*(?:Date\.now\(\)|Math\.random\(\))\s*(?:;\s*)?$/.test(line))) return 'Unrecognized removed test code';
  }
  return null;
}

// Check the committed candidate, never an untrusted diff file in isolation.
export async function guardFix({ test, finding, fix, diagnosis, targetDir } = {}) {
  void test; void diagnosis;
  try {
    const branch = fix?.branch ?? fix?.branchName;
    if (typeof branch !== 'string' || !branch.trim() || branch.startsWith('-')) throw new Error('A candidate branch is required');
    await git(process.cwd(), 'check-ref-format', `refs/heads/${branch}`);
    const target = await realpath(path.resolve(targetDir || process.env.TARGET_DIR || './target'));
    const root = await realpath((await git(target, 'rev-parse', '--show-toplevel')).trim());
    if (!inside(root, target)) throw new Error('TARGET_DIR must be inside the repository');
    const base = (await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
    const candidate = (await git(root, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)).trim();
    if (candidate === base) return { ok: false, notes: 'Empty committed diff' };
    const parents = (await git(root, 'rev-list', '--parents', '-n', '1', candidate)).trim().split(' ');
    if (parents.length !== 2 || parents[1] !== base) throw new Error('Candidate must be a single commit directly atop HEAD');
    const diff = await git(root, 'diff', '--no-ext-diff', '--no-textconv', '--binary', base, candidate, '--');
    if (fix.diffPath && await readFile(fix.diffPath, 'utf8') !== diff) throw new Error('Supplied diffPath does not match committed diff');
    const raw = await git(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', base, candidate, '--');
    if (!raw) return { ok: false, notes: 'Empty committed diff' };
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length - 1; i += 2) {
      const status = parts[i];
      const file = parts[i + 1];
      const absolute = path.resolve(root, file);
      if (!inside(target, absolute) || absolute === target) return { ok: false, notes: `Change outside TARGET_DIR: ${file}` };
      const relative = path.relative(target, absolute);
      const testFile = isTestFile(relative, finding?.file, target);
      if (status !== 'A' && status !== 'M' && status !== 'D') return { ok: false, notes: `Unsupported change: ${file}` };
      if (status === 'D' && testFile) return { ok: false, notes: `Deleted test file: ${file}` };
      const patch = await git(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', base, candidate, '--', `:(literal)${file}`);
      if (/^(?:Binary files |GIT binary patch|old mode |new mode |new file mode 120000|new file mode 160000)/m.test(patch)) return { ok: false, notes: `Unsupported binary or mode change: ${file}` };
      const reason = suspicious(patch, testFile);
      if (reason) return { ok: false, notes: `${reason}: ${file}` };
    }
    return { ok: true, notes: 'Committed diff passed heuristic guard; human review is still required.', diff, commit: candidate };
  } catch (error) {
    return { ok: false, notes: `Cannot verify committed branch diff: ${redactCredentials(error.message)}` };
  }
}

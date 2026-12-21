const TEST_DECLARATION =
  /^\s*(?:test|it|specify)\s*\(/;

const ASSERTION =
  /\bassert\.(?:ok|equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|throws|rejects|match|doesNotMatch)\s*\(/;

const UNSAFE_TEST_PATTERN =
  /\b(?:test|it|specify|describe)\s*\.\s*(?:skip|todo)\b|\b(?:xit|xdescribe|xtest)\s*\(/i;

const RETRY_PATTERN =
  /\b(?:retry|retries|retryCount|maxRetries)\b/i;

export function runGuard({ diff = '' } = {}) {
  const violations = [];

  if (typeof diff !== 'string' || !diff.trim()) {
    return {
      ok: false,
      violations: ['No diff supplied for inspection.']
    };
  }

  const lines = diff.split('\n');
  const addedLines = [];
  const removedLines = [];

  let currentFile = '';
  let deletedFile = false;

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
     currentFile = line.slice(6);
     deletedFile = false;
 }

if (line.startsWith('--- a/')) {
  currentFile = line.slice(6);
}

if (line.startsWith('deleted file mode')) {
  deletedFile = true;
}

    if (line.startsWith('deleted file mode')) {
      deletedFile = true;
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedLines.push({ file: currentFile, text: line.slice(1) });
    }

    if (line.startsWith('-') && !line.startsWith('---')) {
      removedLines.push({ file: currentFile, text: line.slice(1) });
    }
  }

  if (deletedFile && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(currentFile)) {
    violations.push(`Test file deleted: ${currentFile}`);
  }

  for (const item of removedLines) {
    if (
      /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(item.file) &&
      TEST_DECLARATION.test(item.text)
    ) {
      violations.push(`Test declaration removed from ${item.file}`);
    }

    if (ASSERTION.test(item.text)) {
      violations.push(`Assertion removed from ${item.file}`);
    }
  }

  for (const item of addedLines) {
    if (UNSAFE_TEST_PATTERN.test(item.text)) {
      violations.push(`Skipped or todo test pattern found in ${item.file}`);
    }

    if (RETRY_PATTERN.test(item.text)) {
      violations.push(`Possible retry logic found in ${item.file}`);
    }

    if (/assert\.ok\s*\(\s*true\s*\)/.test(item.text)) {
      violations.push(`Always-true assertion found in ${item.file}`);
    }

    if (
      /assert\.(?:equal|strictEqual)\s*\(\s*([^,]+)\s*,\s*\1\s*\)/.test(item.text)
    ) {
      violations.push(`Potentially weakened assertion found in ${item.file}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations
  };
}



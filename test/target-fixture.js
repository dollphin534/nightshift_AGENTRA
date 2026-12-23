import { readFile } from 'node:fs/promises';

// Tests exercise the frozen pre-fix target even when the checkout is a candidate.
export function normalizeExampleTest(text) {
  const original = 'const operations = Math.random() < 0.5 ? [setup, check] : [check, setup];';
  const fixed = 'const operations = [setup, check];';
  if (text.split(original).length === 2 && !text.includes(fixed)) return text;
  if (text.split(fixed).length === 2 && !text.includes(original)) return text.replace(fixed, original);
  throw new Error('Target test fixture has an unexpected setup-order expression');
}

export async function originalExampleTest() {
  return normalizeExampleTest(await readFile(new URL('../target/test/example.test.js', import.meta.url), 'utf8'));
}

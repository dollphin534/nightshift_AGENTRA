import { createHash } from 'node:crypto';

// Frozen fingerprints of the clean, tracked target at the time this oracle was
// authored. The candidate differs only by replacing the randomized operations
// expression with `const operations = [setup, check];`.
const ORIGINAL = Object.freeze({
  'package.json': '61a84862e6dd5410dd2e792586f0d4bade8086c9fe4c249a02d5cf2fce4a7928',
  'src/helpers.js': '25aee7d819605c1ec5c072730b5830072288b4439ab6fb401533f34ea991af65',
  'test/example.test.js': '01a2fc77e6395118ad8665b42166b168c0b3007ad9eccf7ff092cfa722f90fa4',
});
const FIXED_TEST = '6cad4adba14a485e5bc1c16d77984a7da4a2baddee3ac00a97233b37792074c0';
const SELECTED_TEST = 'setup precedes the order-dependent check';
const SELECTED_FILE = 'test/example.test.js';

function validateFiles(records, expected) {
  // The caller must enumerate directories as well as files, including empty
  // directories; omission of entries cannot be detected by this preflight.
  if (!Array.isArray(records) || records.length !== Object.keys(expected).length + 2) throw new Error('Oracle snapshot does not match');
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record.path !== 'string' || seen.has(record.path)) throw new Error('Oracle snapshot does not match');
    seen.add(record.path);
    if (record.path === 'src' || record.path === 'test') {
      if (record.type !== 'directory' || record.data !== undefined) throw new Error('Oracle snapshot does not match');
      continue;
    }
    if (!Object.hasOwn(expected, record.path) || !Buffer.isBuffer(record.data) || record.executable !== false || record.type !== 'file') {
      throw new Error('Oracle snapshot does not match');
    }
    if (createHash('sha256').update(record.data).digest('hex') !== expected[record.path]) throw new Error('Oracle snapshot does not match');
  }
}

// Only the precise, audited target and setup-order fix are supported. The
// container adapter must call this on the complete records it actually writes
// into its private read-only snapshot, never on a separate preflight copy.
export function validateSetupOrderCandidate({ candidate, test, file } = {}) {
  if (test !== SELECTED_TEST || file !== SELECTED_FILE) throw new Error('Oracle selected test does not match');
  validateFiles(candidate, { ...ORIGINAL, [SELECTED_FILE]: FIXED_TEST });
}

export function validateSetupOrderOriginal(original) {
  validateFiles(original, ORIGINAL);
}

export function validateSetupOrderPreflight({ original, candidate, test, file } = {}) {
  validateSetupOrderOriginal(original);
  validateSetupOrderCandidate({ candidate, test, file });
}

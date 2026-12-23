import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflow = new URL('../.github/workflows/sonar-pr.yml', import.meta.url);

function job(text, name) {
  const match = text.match(new RegExp(`^  ${name}:\\s*\\n([\\s\\S]*?)(?=^  [a-z][a-z-]*:\\s*\\n|(?![\\s\\S]))`, 'm'));
  assert.ok(match, `${name} job must exist`);
  return match[1];
}

test('SonarCloud workflow triggers on PR creation and analyzes the pinned head without running candidate code', async () => {
  const text = await readFile(workflow, 'utf8');
  assert.match(text, /pull_request:\s*\n\s*types:\s*\[opened, synchronize, reopened\]/);
  assert.match(text, /branches:\s*\[main\]/);
  const prJob = job(text, 'sonar');
  assert.match(prJob, /head\.repo\.full_name == github\.repository/);
  assert.match(prJob, /ref:\s*\$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(prJob, /sonar\.scm\.revision=\$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(prJob, /fetch-depth:\s*0/);
  assert.match(prJob, /persist-credentials:\s*false/);
  assert.match(prJob, /actions\/checkout@[a-f0-9]{40}/);
  assert.match(prJob, /SonarSource\/sonarqube-scan-action@[a-f0-9]{40}/);
  assert.match(prJob, /SONAR_TOKEN:\s*\$\{\{ secrets\.SONAR_TOKEN \}\}/);
  assert.doesNotMatch(prJob, /^\s*run\s*:/m);
});

test('SonarCloud analyzes the exact main push commit in a separate job', async () => {
  const text = await readFile(workflow, 'utf8');
  assert.match(text, /^  push:\s*\n    branches:\s*\[main\]/m);
  const mainJob = job(text, 'sonar-main');
  assert.match(mainJob, /if:\s*github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(mainJob, /ref:\s*\$\{\{ github\.sha \}\}/);
  assert.match(mainJob, /sonar\.scm\.revision=\$\{\{ github\.sha \}\}/);
  assert.match(mainJob, /fetch-depth:\s*0/);
  assert.match(mainJob, /persist-credentials:\s*false/);
  assert.match(mainJob, /actions\/checkout@[a-f0-9]{40}/);
  assert.match(mainJob, /SonarSource\/sonarqube-scan-action@[a-f0-9]{40}/);
  assert.match(mainJob, /SONAR_TOKEN:\s*\$\{\{ secrets\.SONAR_TOKEN \}\}/);
  assert.doesNotMatch(mainJob, /^\s*run\s*:/m);
});

test('coverage runs separately without secrets and both scanners import the same-run reports', async () => {
  const text = await readFile(workflow, 'utf8');
  assert.match(text, /^permissions:\s*\{\}/m);
  const coverage = job(text, 'coverage');
  assert.match(coverage, /github\.event_name == 'push' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(coverage, /permissions:\s*\{\}/);
  assert.match(coverage, /TARGET_SHA:\s*\$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  assert.match(coverage, /GIT_CONFIG_GLOBAL:\s*\/dev\/null/);
  assert.match(coverage, /GIT_TERMINAL_PROMPT:\s*'0'/);
  assert.match(coverage, /git fetch --depth=1 origin "\$TARGET_SHA"/);
  assert.match(coverage, /test "\$\(git rev-parse HEAD\)" = "\$TARGET_SHA"/);
  assert.match(coverage, /npm ci --ignore-scripts/);
  assert.match(coverage, /--experimental-test-coverage/);
  assert.match(coverage, /--test-reporter=lcov/);
  assert.match(coverage, /if test -f src\/snapshot\.py; then/);
  assert.match(coverage, /test -f test\/test_snapshot\.py/);
  assert.match(coverage, /BASE_SHA:\s*\$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(coverage, /git show "\$BASE_SHA:test\/test_snapshot\.py" > test\/test_snapshot\.py/);
  assert.match(coverage, /git ls-files --error-unmatch 'src\/\*\.py'/);
  assert.match(coverage, /pip install --only-binary :all: coverage==7\.6\.12/);
  assert.match(coverage, /coverage run --source=src -m unittest/);
  assert.match(coverage, /coverage xml -o coverage\/python\.xml/);
  assert.match(coverage, /overwrite:\s*true/);
  assert.match(coverage, /actions\/upload-artifact@[a-f0-9]{40}/);
  assert.doesNotMatch(coverage, /(?:SONAR_TOKEN|GITHUB_TOKEN|secrets\.)/);
  for (const name of ['sonar', 'sonar-main']) {
    const scanner = job(text, name);
    assert.match(scanner, /needs:\s*coverage/);
    assert.match(scanner, /actions\/download-artifact@[a-f0-9]{40}/);
    assert.match(scanner, /name:\s*sonar-coverage-\$\{\{ github\.run_id \}\}/);
    assert.match(scanner, /-Dproject\.settings=\/dev\/null/);
    assert.match(scanner, /-Dsonar\.scanner\.autoconfig\.enabled=false/);
    assert.match(scanner, /sonar\.javascript\.lcov\.reportPaths=coverage\/lcov\.info/);
    assert.match(scanner, /sonar\.python\.coverage\.reportPaths=coverage\/python\.xml/);
    assert.match(scanner, /sonar\.python\.version=3\.9,3\.11,3\.12/);
    assert.match(scanner, /sonar\.qualitygate\.wait=true/);
    assert.doesNotMatch(scanner, /^\s*run\s*:/m);
  }
});

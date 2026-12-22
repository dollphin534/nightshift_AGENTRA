import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflow = new URL('../.github/workflows/sonar-pr.yml', import.meta.url);

test('SonarCloud workflow triggers on PR creation and analyzes the pinned head without running candidate code', async () => {
  const text = await readFile(workflow, 'utf8');
  assert.match(text, /pull_request:\s*\n\s*types:\s*\[opened, synchronize, reopened\]/);
  assert.match(text, /branches:\s*\[main\]/);
  assert.match(text, /head\.repo\.full_name == github\.repository/);
  assert.match(text, /ref:\s*\$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(text, /sonar\.scm\.revision=\$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(text, /fetch-depth:\s*0/);
  assert.match(text, /persist-credentials:\s*false/);
  assert.match(text, /actions\/checkout@[a-f0-9]{40}/);
  assert.match(text, /SonarSource\/sonarqube-scan-action@[a-f0-9]{40}/);
  assert.match(text, /SONAR_TOKEN:\s*\$\{\{ secrets\.SONAR_TOKEN \}\}/);
  assert.doesNotMatch(text, /^\s*run\s*:/m);
});

test('SonarCloud analyzes the exact main push commit in a separate job', async () => {
  const text = await readFile(workflow, 'utf8');
  assert.match(text, /^  push:\s*\n    branches:\s*\[main\]/m);
  const mainJob = text.match(/^  sonar-main:\s*\n(?:(?:    .*)?\n)*$/m)?.[0];
  assert.ok(mainJob, 'main analysis job must exist');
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

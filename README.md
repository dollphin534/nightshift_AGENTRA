# nightshift_AGENTRA

Flaky Night Shift reruns a test suite to find tests that both pass and fail on the same code, attempts fixes on separate Git branches using Tirion, and writes a morning report. It never merges candidate pull requests. Automated proof is restricted to the documented target and fails closed outside that scope.

Built from scratch with Tirion.

## How to run

Requires Node.js 22.18 or later.

```sh
npm install
npm test
npm start
npm run hunt
npm run crew
```

The hunter runs the Node test suite in `./target` 20 times and prints JSON
with separate `flaky`, `stable`, and `broken` lists. Each record counts the
runs in which that test produced a pass or fail; skipped and TODO tests are
excluded. Set `TARGET_DIR` to select another test project, `RUNS` to a positive
integer to change the run count, and `LOG_FILE` to change the default log path
(`runs/nightshift.log`). For example:

```sh
TARGET_DIR=./target RUNS=10 npm run hunt
```

## Durable crew

`npm run crew` runs repeated cycles until `MAX_HOURS` (default 6) or
`MAX_CYCLES` (default 1000), pausing `CYCLE_PAUSE_SECONDS` (default 120)
between cycles. Hunts begin at 20 reruns and grow by one per cycle to 100.
Each flaky test is attempted at most three times and kept only after guard,
reviewer and isolated branch proof all pass. The fixer launches Tirion with
all tools and subagents disabled, receives a patch, commits it on a separate
branch, and saves the complete diff under `RUNS_DIR`. Tirion retains its host
login, but candidate code is not executed by Tirion. Set `TIRION_BIN` to select
the executable.
`RUNS_DIR` must be outside `TARGET_DIR`. With `OMEGA_MODEL` unset, the reviewer
is a stub and cannot approve a fix; the fixer still launches Tirion. For example:

```sh
OMEGA_MODEL= RUN_ID=demo MAX_HOURS=0.02 CYCLE_PAUSE_SECONDS=5 npm run crew
```

Each cycle processes flaky tests with `diagnose`,
`fix`, and `check` steps. With `OMEGA_MODEL` set, diagnosis and review use the
`omega run --backend` CLI, which can use Omega's saved OAuth login. An
unqualified model uses the `openai` backend; `vendor:model` selects a backend.
Without `OMEGA_MODEL`, diagnosis and review use offline stubs. Model calls send
the test contents, failure output, and proposed diff to the configured provider. It writes `runs/report.md` and stores completed Omega step runs in
`runs/workflow-runs.json`. Set `RUNS_DIR` to change that directory and `RUN_ID`
to select a run (default `nightly`). Reusing an ID reuses completed results;
choose a new ID for a fresh hunt. Omega encrypts its file store using its store
key (by default under `~/.omega`; `OMEGA_HOME` can select another location).
Keep that key to resume the stored runs.

Each step is a separate Omega workflow run, saved after it succeeds. A crash
between a step's side effect and its store save can repeat that step, so future
real fix and check implementations must be idempotent. Concurrent executions
of the same run ID are not coordinated and should be avoided. The guard checks
the committed diff and screens for common unsafe changes; the reviewer sees
that verified diff and proof reruns the verified commit. The guard is heuristic,
not a semantic proof, and neither it nor the model replaces human review.

## PR quality gate

After local guard, reviewer and proof checks pass, the crew pushes the verified
candidate commit (never force-pushing) and creates or reuses an open PR; it
never merges it. Configure the following at runtime (see the secure setup below):

```text
GITHUB_OWNER=dollphin534
GITHUB_REPO=nightshift_AGENTRA
GITHUB_BASE=main
GITHUB_TOKEN=<GitHub token>
SONAR_TOKEN=<SonarCloud token>
SONAR_PROJECT_KEY=dollphin534_nightshift_AGENTRA
SONAR_GATE_REQUIRED=true
GATEKEEPER_TIMEOUT_MS=300000
GATEKEEPER_POLL_INTERVAL_MS=5000
```

Use a GitHub token with repository contents write and pull requests read/write,
and a SonarCloud token with Browse access to the project. The `origin` push URL
must be the matching `github.com` repository, and the branch must match the
fixer's `nightshift/fix-...` naming scheme. An existing remote branch must
already point to the verified commit; the gatekeeper will not advance it. The remote is read from the Git
repository containing `TARGET_DIR`. HTTPS Git operations require a configured noninteractive Git credential helper;
the GitHub token is used for the GitHub API, not as a fallback Git credential.
SSH push needs a separately configured SSH identity. Configure SonarCloud
PR analysis or your existing CI to analyze PRs; this code only waits for its
result. The gate requires the SonarCloud PR entry's analyzed commit to match the
verified candidate and checks the GitHub PR head again before accepting `OK`.
Missing data, stale analysis, errors and timeouts never count as a pass.

`SONAR_GATE_REQUIRED` defaults to `true`: only a passing gate keeps a fix. Set
it explicitly to `false` to keep a locally proven fix when the gate is
unavailable, pending or times out; an explicitly failed gate still rejects it.
A closed existing PR is not recreated automatically. Each report includes the
PR URL, verdict and reason. The gate uses login-independent tokens; never
commit them or put them in URLs, prompts or candidate worktrees. Tirion and
Omega keep their existing login/OAuth configuration; they and other unrelated
child processes do not receive the gate tokens. HTTPS Git authentication uses the configured Git credential helper and fails
closed without one; the gatekeeper does not pass its API token to Git or provide
a token-bearing askpass socket. SSH push continues to use the configured SSH identity.

### Secure runtime configuration

Create a private environment file **outside the repository and all candidate
worktrees**, for example `$HOME/.config/nightshift/gate.env`. Create its parent
and file with restrictive permissions (`mkdir -p "$HOME/.config/nightshift"`,
`chmod 700 "$HOME/.config/nightshift"`, `umask 077`), then use a private editor
to put the configuration above into the file and `chmod 600` it. Paste tokens
only into that file, not into commands or shell history. Keep the file separate
from target projects, backups and shared logs. Existing environment variables
take precedence over Node's `--env-file` values; unset stale token variables
before starting if necessary. Run the crew directly with:

```sh
node --env-file="$HOME/.config/nightshift/gate.env" src/workflow.js
```

For a one-cycle real-agent dry run, after completing the security and quality
gate prerequisites, use the following. It can consume model credits and create
candidate branches or pull requests; it does not merge them:

```sh
TMPDIR="$(cd "${TMPDIR:-/tmp}" && pwd -P)" \
OMEGA_MODEL=gpt-6-luna SONAR_GATE_REQUIRED=true \
RUN_ID=final-dry-run MAX_HOURS=0.1 MAX_CYCLES=1 CYCLE_PAUSE_SECONDS=0 \
node --env-file="$HOME/.config/nightshift/gate.env" src/workflow.js
```

After the dry run and all required checks pass, the corresponding six-hour run
uses a fresh ID. A cycle already in progress may finish after the deadline:

```sh
TMPDIR="$(cd "${TMPDIR:-/tmp}" && pwd -P)" \
OMEGA_MODEL=gpt-6-luna SONAR_GATE_REQUIRED=true \
RUN_ID=overnight-six-hours MAX_HOURS=6 MAX_CYCLES=1000 \
node --env-file="$HOME/.config/nightshift/gate.env" src/workflow.js
```

Both write `runs/nightshift.log`, `runs/report.md`, and
`runs/workflow-runs.json` by default. To resume, rerun the corresponding command
with the same `RUN_ID` and retained Omega store key; never run the same ID
concurrently. These commands are not evidence that six unattended hours ran.

Alternatively provide the two token environment variables securely to the
parent process through your deployment's secret manager. Do not export them
globally or write them into a candidate.

**Security boundary:** Environment filtering and the configured Git credential
helper do not prevent a hostile process running as the same host user from
reading this file or using credentials accessible to that user. Do not run the
crew under that threat model without an independently enforced identity boundary.
Hunter and proof execute candidate tests in
Docker with networking disabled, as a non-root user, with capabilities dropped,
resource limits, a read-only root filesystem and a writable temporary workspace.
They receive a filtered snapshot rather than the host repository or home. The
fixer uses tool-free Tirion to produce a patch; GitHub and SonarCloud operations
remain outside the candidate container. Treat Docker Desktop and the pinned image
as trusted infrastructure: Docker is a security boundary, not a guarantee
against a container escape or unknown credentials already embedded in candidate
source. The runner fails closed if Docker, the pinned image, or the system
`/usr/bin/python3` runtime is unavailable. Its snapshot helper uses
no-follow, directory-relative file operations and refuses symlinks and hard
links. Local fixer and proof Git operations disable hooks and filesystem monitors and refuse
repositories with configured local Git filters, so a checkout cannot run those
host commands on candidate content. The offline runner supports dependency-free
Node projects; it rejects installed `node_modules`, declared external dependencies
and package workspaces rather than provisioning dependencies from the host or network.

The protected proof oracle currently accepts only the exact canonical target and
the setup-before-check fix (`[setup, check]`). It checks the original commit,
candidate snapshot, selected test, and ordered setup/check outcomes on every run.
Other tests and fixes fail closed; this is not a general-purpose proof oracle.
It assumes the host runner, its private snapshot and Docker are not modified by a
hostile process running as the same OS user; it does not isolate such processes.

Provision the pinned official Node image before running the crew or the full
test suite (Docker Desktop's executable may need to be added to `PATH`):

```sh
docker pull node:22.18.0-bookworm-slim@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e
node scripts/check-container-isolation.js
```

The canary uses synthetic credentials and checks the actual Docker boundary. To
test locally without creating a PR or using AI credits, run:

```sh
OMEGA_MODEL= npm test
OMEGA_MODEL= node scripts/pull-the-plug.js
```

### SonarCloud PR analysis

The gate pushes a candidate branch before opening its PR. SonarCloud automatic
analysis documents push events to an existing PR branch as triggers; therefore
that sequence can leave a new PR without an analysis. The optional
`.github/workflows/sonar-pr.yml` runs a scan for same-repository PRs on open,
synchronize and reopen, checks out the exact head SHA and does not run candidate
code. It is **not active on the default branch merely because it exists here**.

Before enabling this workflow, the repository owner must:

1. In SonarCloud, open **Administration → Analysis Method** and turn off
   automatic analysis. SonarCloud states automatic and CI-based analysis cannot
   run together.
2. Configure the GitHub repository's `SONAR_TOKEN` Actions secret with an
   existing SonarCloud token authorized to execute analysis for this project.
   Do not put the token in the repository or a command.
3. Review, commit and deploy the workflow to the repository's default branch
   through the normal integration process. This project never merges candidate
   fixes automatically.
4. For an existing unanalysed PR, trigger its `reopened` event after the workflow
   is available, or open a fresh test PR, then check its Actions run and the
   SonarCloud PR entry. Confirm its analyzed commit matches the PR head.

For an actual integration check, first configure and enable a SonarCloud PR
analysis method for this project. Choose a disposable candidate that has
already passed guard, reviewer and proof, and use its verified commit SHA.
The following command **pushes that branch and may create a PR**; it never
merges the PR. Set the two placeholders without putting credentials in them:

```sh
CANDIDATE_BRANCH='nightshift/fix-<candidate-id>' \
CANDIDATE_COMMIT='<verified-40-character-sha>' \
node --env-file="$HOME/.config/nightshift/gate.env" --input-type=module <<'EOF'
import { gatekeeper } from './src/gatekeeper.js';
const result = await gatekeeper({
  branch: process.env.CANDIDATE_BRANCH,
  commit: process.env.CANDIDATE_COMMIT,
  cwd: process.env.TARGET_DIR || './target',
});
console.log(JSON.stringify(result, null, 2));
if (result.verdict !== 'passed') process.exitCode = 1;
EOF
```

Confirm the reported PR URL and its head SHA in GitHub, and confirm the matching
PR analysis and commit in SonarCloud. Missing or stale PR analysis times out;
it is never replaced by the main-branch result.

## Tools used
- Tirion: used to build the project and to generate candidate fixes
- Omega: runs the durable workflow and resumes it after a restart
- SonarQube Cloud: quality gate for pull requests and `main`
- GitHub and GitHub Actions: pull requests and CI
- Docker: isolated test runs
- Node.js: runtime and test runner
- Claude: helped debug a failing test and plan the submission

On macOS, run tests with `TMPDIR="$(cd "$TMPDIR" && pwd -P)" npm test`.


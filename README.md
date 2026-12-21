# nightshift_AGENTRA

Flaky Night Shift is a planned crew of AI agents that reruns a test suite to find tests that both pass and fail on the same code, fixes each flaky test on its own Git branch using Tirion, and writes a morning report. It never merges anything. This initial project is a scaffold and does not yet implement that workflow.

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

`npm run crew` runs the hunter and processes each flaky test with `diagnose`,
`fix`, and `check` steps. With `OMEGA_MODEL` set, diagnosis and review use the
`omega agents run` CLI; an unqualified model name is prefixed with `openai:`.
That CLI currently requires a provider API key even when Omega has an OAuth
login. Without `OMEGA_MODEL`, diagnosis and review use offline stubs. The fix
step is also a stub: it does not modify code or create branches, so its empty
diff is rejected by the reviewer. Model calls send the test contents, failure
output, and proposed diff to the configured provider. It writes `runs/report.md` and stores completed Omega step runs in
`runs/workflow-runs.json`. Set `RUNS_DIR` to change that directory and `RUN_ID`
to select a run (default `nightly`). Reusing an ID reuses completed results;
choose a new ID for a fresh hunt. Omega encrypts its file store using its store
key (by default under `~/.omega`; `OMEGA_HOME` can select another location).
Keep that key to resume the stored runs.

Each step is a separate Omega workflow run, saved after it succeeds. A crash
between a step's side effect and its store save can repeat that step, so future
real fix and check implementations must be idempotent. Concurrent executions
of the same run ID are not coordinated and should be avoided. The reviewer
fails closed on removed lines and common skip, retry, and timeout additions;
its model verdict is advisory, not a substitute for human review.

## Tools used


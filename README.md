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

`npm run crew` runs the hunter and processes each flaky test with placeholder
`diagnose`, `fix`, and `check` steps; these stubs do not modify code or create
branches. It writes `runs/report.md` and stores completed Omega step runs in
`runs/workflow-runs.json`. Set `RUNS_DIR` to change that directory and `RUN_ID`
to select a run (default `nightly`). Reusing an ID reuses completed results;
choose a new ID for a fresh hunt. Omega encrypts its file store using its store
key (by default under `~/.omega`; `OMEGA_HOME` can select another location).
Keep that key to resume the stored runs.

Each step is a separate Omega workflow run, saved after it succeeds. A crash
between a step's side effect and its store save can repeat that step, so future
real fix and check implementations must be idempotent. Concurrent executions
of the same run ID are not coordinated and should be avoided.

## Tools used


# Update 3: J1, J3

ABCA line numbers are at `main` @ `681770d` (same as Updates 1 and 2). Paths under `cdk/src/handlers/` unless shown. Line numbers of new files are in this repo.

Run the J1 tests: `./scripts/run-update-3.sh` (Python 3.11+, no AWS account; DynamoDB is moto).

---

## J1. "Add a `depends_on` list. Every minute, scan all tasks and start any whose dependencies are COMPLETED."

### What is right

- `depends_on` as the input. ABCA's graph nodes have the same shape (`shared/orchestration-dag.ts:82` `validateDag` takes `{id, depends_on}`), and the E1 route in Update 2 accepts exactly this.
- A periodic sweep, **as a backstop**. ABCA has one because stream events do get lost: `reconcile-stranded-orchestrations.ts` (header, lines 20-51), every 10 minutes (`cdk/src/constructs/stranded-orchestration-reconciler.ts:107`).

### What is risky

| Risk | Why it breaks | What ABCA does |
|---|---|---|
| **Scale** | A Scan reads every task ever created. DynamoDB charges for every item scanned, even ones a filter drops, and returns 1 MB per page. The run gets slower and more expensive every week and finally passes the Lambda timeout. B also waits up to a minute after A ends. | Primary trigger is the TaskTable stream, filtered to terminal statuses (`cdk/src/constructs/orchestration-reconciler.ts:147-161`). The sweep scans only the orchestration table's meta rows (`reconcile-stranded-orchestrations.ts:128-131`), not all tasks. |
| **Two runs start B twice** | A run that takes over a minute overlaps the next one, and scheduled invocations can be delivered more than once. Both read "A COMPLETED, B waiting", both start B: two branches, two PRs, double cost. | Claim the row first (`child_status IN (blocked, ready)` → `releasing`, `shared/orchestration-release.ts:456`), and only the winner creates the task (`:520`) with a fixed idempotency key (`:429-432`). The comment at `:434-450` describes the double-start bug this fixed. |
| **"COMPLETED" is the wrong test** | ABCA writes COMPLETED with `build_passed=false` when the build fails. PR opened is not merged, and merged is not accepted. | Success = `COMPLETED && build_passed !== false` (`shared/orchestration-reconcile.ts:84-85`). That is "PR opened, build green", which is why B can stack on A's branch. |
| **No failure path** | If A is FAILED, CANCELLED or TIMED_OUT, B stays waiting forever and nobody is told. | Dependents, direct and indirect, are set to `skipped` (`orchestration-reconcile.ts:151-162`); a retried A un-skips them (`computeRecoveryPlan`, `:218`). |
| **No branch rule** | The design never says where B starts, which is the actual requirement. | `selectBaseBranch` (`shared/orchestration-base-branch.ts:73`): one predecessor → its branch; several → main, then merge them. |
| **No graph check** | A cycle or an unknown id means a task that never starts and never fails. | `validateDag` rejects `cycle`, `dangling_edge`, `duplicate_id` at submit. |

"Accepted" cannot be a start condition: it is only known days later (no revert, no fix-forward). It belongs in metrics (Update 2, E4), not in the scheduler.

### The three tests (code)

`update-3/j1/` runs the same tests against two implementations on the same table:

- `depsched/naive.py`: the AI's design, as written. Scan everything (`scan_all`, line 9), start if every dependency is COMPLETED (`find_ready`, line 19), then an unconditional status write (`tick`, line 27).
- `depsched/fixed.py`: what I would change. Each change names the ABCA code it follows (docstring, lines 1-22).

| Test (`tests/test_j1.py`) | What it does | AI design | Fixed |
|---|---|---|---|
| 1. `test_two_overlapping_runs_start_b_exactly_once` (line 18) | Two runs in threads. A barrier makes both read before either writes. Assert B is started once. | **Fails**: B started 2 times | Passes |
| 2. `test_b_starts_only_when_a_is_finished_the_way_b_needs` (line 64), 8 cases | A ends FAILED / CANCELLED / TIMED_OUT / COMPLETED with a failed build / PR open, closed or merged, under B's `finish_rule` `pr_opened` or `merged`. Assert B's status, how many times it started, its base branch, the skip reason, and that C (depends on B) is skipped too. | **Fails all 8**: B waits forever after a failure, starts after a failed build, ignores `merged`, has no base branch | Passes |
| 3. `test_one_run_reads_only_waiting_tasks_and_their_dependencies` (line 88) | 2,000 old finished tasks + 1 waiting task. Count items DynamoDB examined in one run (`ScannedCount`, plus 1 per GetItem). Assert ≤ 2. | **Fails**: 2,002 items | Passes: 2 |

The AI-design runs are marked `xfail(strict=True)` (`tests/conftest.py`, `SCHEDULERS`): the suite is green only while the AI design keeps failing and the fixed one passes. Result: **10 passed, 10 xfailed**.

I also checked test 1 catches the right thing: with the claim weakened to `#s = :waiting OR attribute_exists(task_id)` in `fixed.py:67`, test 1 fails with B started twice.

**One thing the emulator got wrong.** The first run of test 1 failed for the fixed version too. moto checks a `ConditionExpression` and then writes, without a lock, so both threads passed the same condition. Real DynamoDB does the check and the write atomically for one item. `conftest.py` (`_one_request_at_a_time`, line 31) serialises requests to restore that; the barrier still forces both runs to read before either writes. Before trusting "B starts once" in production, I would run test 1 against DynamoDB Local or a sandbox table.

### What I would keep and change

Keep: `depends_on` as the input, and a periodic sweep as the backstop.

Change (all in `fixed.py`):

1. **Read only waiting tasks.** A sparse index: `waiting_shard` exists only while a task is WAITING (`depsched/table.py`), so the sweep queries the waiting tasks (`find_waiting`, line 29) and the claim removes the attribute (line 66). In production the primary trigger is the TaskTable stream, as in ABCA; this sweep only catches lost events. At very large scale, one `"W"` partition becomes hot; shard it (`W#0..W#n`).
2. **Claim before starting.** Conditional `WAITING → RELEASING` (`_claim`, line 60, condition at line 67). Only the winner calls the launcher, with `idempotency_key=task_id`.
3. **Explicit "finished".** `dependency_state` (line 41): failed build = failed; `finish_rule` `pr_opened` (ABCA's rule today) or `merged` (waits for the PR sweep; a closed PR = failed).
4. **Skip, with a reason.** A failed dependency moves B to SKIPPED with `skip_reason`. `tick` (line 99) repeats while something moved, so the skip reaches C in the same run.
5. **Decide the branch.** `base_branch` (line 54): one dependency under `pr_opened` → its branch; `merged` or several → `main`.

Not covered here: a crash between the claim and the launch leaves B in RELEASING. ABCA's sweep handles the same hole for its rows (`reconcile-stranded-orchestrations.ts:35-38`); here the sweep would retry RELEASING rows older than a few minutes with the same idempotency key. Cycle and cross-user checks happen at submit; Update 2's E1 tests already cover cycle and unknown-id rejection on the real ABCA handler.

**Overall:** the better change is not a second scheduler. Send `depends_on` to the executor ABCA already has, which is what Update 2's E1 code does.

---

## J3. "Added metrics, all 40 tests pass, lint is clean." The tests mock the DB, the clock and the LLM.

### What I still don't know

- **Whether it works against the real database.** A mocked DB accepts any write. It does not check a `ConditionExpression`, IAM, the table name, or types. Example: ABCA stores `cost_usd` as a string (`agent/src/task_state.py:265-266`), and a mock that returns a number hides that. ABCA's own `cdk/test/handlers/scoreboard-metrics.test.ts:22-23` replaces the DynamoDB client with `jest.fn()`, so its claim-before-count logic is not tested against DynamoDB there either.
- **Whether it counts once.** Stream records are redelivered and tasks are retried. Mocks usually call each thing once.
- **Whether the time logic is right.** A mocked clock tests only the instants someone chose: not week or month boundaries, time zones, or a PR merged days after the task.
- **Whether the 40 tests cover the new lines,** and whether any test, threshold or lint rule was changed to get green. ABCA enforces `--cov-fail-under=89` (`agent/mise.toml:69`) and fixed complexity ceilings (`agent/src/pipeline.py:1060`, "must not grow").
- **Which lint ran.** The agent runs the repo's `lint_command` or `mise run lint` (`agent/src/post_hooks.py:783`). `mise run quality` runs ESLint with `--fix` (`mise.toml:101-102`), so "clean" can mean the linter rewrote files.
- **Whether all the places for a new number were changed.** `shared/scoreboard.ts:33-45` lists 7 (definition, period aggregate, API type and its 2 mirrors, console, CLI, 2 docs), and `mise run check:types-sync` (`mise.toml:149`) checks the type mirrors.
- **Cost and cardinality:** a per-user CloudWatch dimension is unbounded.

### What I would check, in order (stop at the first failure)

1. **Read the diff of tests, mocks and config first.** Any change to coverage thresholds, lint rules, `noqa`, `skip`, or deleted assertions → reject.
2. **Run CI myself** from a clean checkout (`mise run lint`, `mise run test`, `mise run check:types-sync`). Do not trust the PR text.
3. **Coverage of the changed lines only.**
4. **Read the definition against the spec.** What exactly is counted? Retries? Orchestration tasks (`prFollowed` excludes them, `scoreboard.ts:352`)?
5. **One integration test with the real database** (DynamoDB Local): real serialized records, and the same stream record delivered twice → counted once.
6. **Clock edge cases:** a week boundary in UTC, a late merge (the 14-day cohort rule from E4).
7. **Sandbox deploy:** compare the metric with a hand count over a known set of tasks.

**Reject if:** a test or threshold was weakened; there is no test for redelivery or retries; the number disagrees with a hand count; `user_id` is a CloudWatch dimension; or a write that must happen once is not conditional.

### Who should check

| Checker | Enough when |
|---|---|
| The same agent | Mechanical work with an objective check: formatting, lint fixes, re-running tests, typos. |
| Another agent | Independent review: different prompt, ideally a different model, read-only access. It compares spec to diff and writes adversarial tests. ABCA has a `coding/pr-review-v1` workflow on a cheaper model (`docs/design/ARCHITECTURE.md:67`). |
| A person | Anything that defines meaning (a metric people will act on), money, security, data deletion, CI or workflow files, schema changes, and any time two agents disagree. |

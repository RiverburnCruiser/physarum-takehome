# Update 2: E1, E4, P2

Commits the code is written against:

| Repo | Commit | Patches |
|---|---|---|
| ABCA (`aws-samples/sample-autonomous-cloud-coding-agents`) | `main` @ `681770d` (4 Dec 2026; the PDF does not pin ABCA) | `patches/abca/0001..0003` |
| Agentic platform (`aws-samples/sample-agentic-platform`) | `d94cc2fe` (pinned in the PDF) | `patches/agentic-platform/0001` |

Line numbers of upstream files are at those commits. Line numbers of new files are in this repo's `code/` copy.
`scripts/apply-and-test.sh` clones both repos, applies the patches and runs the tests. Nothing needs AWS.

---

## E1. Run task B after task A, starting from A's branch

### What already exists (read before writing code)

ABCA already runs Linear and Jira sub-issues in dependency order. The executor does not care where the graph came from:

| Step | Where |
|---|---|
| Reject a cycle, a dangling edge, a duplicate id | `cdk/src/handlers/shared/orchestration-dag.ts:82` `validateDag` |
| Store one row per node (`OrchestrationTable`, PK `orchestration_id`, SK `sub_issue_id`, `depends_on` list, `child_status`) | `orchestration-store.ts:474` `seedOrchestration` |
| Start a node: claim the row (`blocked`/`ready` → `releasing`) BEFORE creating the task, then `createTaskCore` with a fixed idempotency key | `orchestration-release.ts:456` (claim), `:429-432` (key), `:520` (create) |
| B starts from A's branch (1 predecessor → stack on its branch; several → branch off main and merge them) | `orchestration-base-branch.ts:73` `selectBaseBranch` |
| When A ends, release B or skip it | `orchestration-reconciler.ts:653` `reconcileTerminalChild` (TaskTable stream) → `orchestration-reconcile.ts:104` `computeReconcilePlan` |
| Backstop for a lost stream event | `reconcile-stranded-orchestrations.ts` |

The slot for "a CLI/API request that carries tasks + `depends_on`" is written but has no caller: `orchestration-graph-source.ts:121` `declarativeGraphSource`.

### What I built

`POST /v1/task-graphs`, which hands a graph from the request body to that same executor.

```json
{ "repo": "acme/orders",
  "nodes": [
    { "id": "add-column",   "task_description": "Add a nullable discount_code column ..." },
    { "id": "add-endpoint", "task_description": "Add GET /orders/{id}/discount ...", "depends_on": ["add-column"] } ] }
```

Response `201`: `orchestration_id` and each node's status (`released` with `task_id`/`branch_name`, or `blocked`).

| File | What it does |
|---|---|
| `code/abca/cdk/src/handlers/shared/create-task-graph-core.ts` | `validateTaskGraphRequest` (line 136): shape checks only (ids, lengths, max 20 nodes). `createTaskGraphCore` (line 207): replay check (227), `discoverOrchestration` with `declarativeGraphSource` and `channel_source: 'api'` (240-251), then releases the roots exactly as the Jira processor does after a seed (`jira-webhook-processor.ts:580-632`): `releaseReadyChildren` (273) and `applyTerminalCreateFailures` (284). |
| `code/abca/cdk/src/handlers/create-task-graph.ts` | Lambda entry: verified user, JSON body, `Idempotency-Key` header. |
| `cdk/src/handlers/create-task.ts` (patch 0002) | `event.resource === '/task-graphs'` goes to the graph handler. |
| `cdk/src/constructs/task-api.ts`, `cdk/src/stacks/agent.ts` (patches 0001-0002) | Route `POST /task-graphs` (Cognito), env `ORCHESTRATION_TABLE_NAME`, read/write on the orchestration table. |

Nothing in the executor changed. Later nodes are released by the existing reconciler, and every node still goes through `createTaskCore`, so onboarding, budget, guardrail and the per-user concurrency limit still apply to each one.

Why the route shares the create-task Lambda: with its own Lambda, `test/stacks/microvm-managed-image-nag.test.ts` failed with "491 resources is greater than allowed maximum of 490". The root stack is already at CloudFormation's limit, so a new function (function + role + policy) does not fit. A nested stack is the cleaner long-term fix.

### Where the dependency lives: the separate table (already exists)

| Option | For | Against |
|---|---|---|
| `depends_on` on the task record | One read | "Who waits on A?" needs a scan or a new index. B has no task record until it starts, so where does it live? Release can't be one conditional write. |
| **Separate table (chosen)** | One row per node with its own status, conditional per-node writes, whole-graph view, already built and tested | A second table to keep consistent with TaskTable, so it needs the backstop sweep |
| In the ticket (Linear/Jira links) | People can see and edit it | Only for tracker tasks, rate limits, a human edit can race the run |

The task record only gets a pointer: `channel_metadata.orchestration_id` (stamped at `orchestration-release.ts` `releaseChild`).

### What "A is finished" means

Today: `COMPLETED` and `build_passed !== false` (`orchestration-reconcile.ts:84` `isSuccess`). That is "PR opened and build green", not merged. B stacks on A's unreviewed branch, so B can start at once. If the rule were "merged", B should branch from the default branch instead (A's code is on main by then) and wait for the hourly PR sweep. So the rule changes the starting point. I kept today's rule; a per-edge `finish_rule: 'pr_opened' | 'merged'` is the next step.

### Failure cases, and the test for each

All in `code/abca/cdk/test/handlers/create-task-graph.test.ts`. The tests run the real handler, discovery, store, release and the real reconciler Lambda handler. Only DynamoDB (an in-memory table with real conditional writes, `test/handlers/support/in-memory-ddb.ts`) and `createTaskCore` are faked.

| Case | Behaviour | Test |
|---|---|---|
| A completes, build green | B is released with `orchestration_base_branch` = A's branch | "A completes with a green build -> B starts FROM A's BRANCH" |
| A fails / cancelled / timed out / completes with a red build | B becomes `skipped`, never created | "A ends %s ... B is skipped and never created" (4 cases) |
| Diamond (C needs A and B) | C waits for both, then gets both branches to merge | "C waits for both ..." |
| A ↔ B cycle, or a dependency on an unknown id | 400, nothing stored | "a cycle ..." / "a dependency on an unknown id ..." |
| Same stream event delivered twice | B created once | "the same stream record delivered twice starts B once" |
| Two reconcilers race on A's completion, and the create-time dedupe misses (its GSI read is eventually consistent) | B created once, by the row claim alone | "two reconcilers racing ..." I removed the claim condition (`orchestration-release.ts:456`) and this test failed, so the test does check the claim. |
| Same Idempotency-Key, same graph | 200, nothing new started | "same user + same key ..." |
| Same key, different graph | 409, stored graph unchanged | "same key reused for a different graph" |
| Two users, same key | Two separate graphs (the user id is part of the graph id) | "two users with the same key ..." |

### What can go wrong

- Stacking spreads a bad A: B is built on code nobody reviewed.
- Each node is screened by the guardrail only when it is released. A blocked node with a bad description fails late (it becomes `failed` and its dependents `skipped`, it does not hang).
- Children are created with the user id only, not the user's teams (`releaseChild` passes no `teamIds`), so team budgets are not checked for them. This is existing behaviour for Linear/Jira children too.
- A graph can only reference its own nodes. "Run after my existing task X" (`bgagent submit --after X`) needs an extra check that X belongs to the caller.
- One repo per graph. Cross-repo graphs need per-node repos in the store.

---

## E4. Capture more metrics

### What exists

ABCA has a factory scoreboard. `taskFacts` (`cdk/src/handlers/shared/scoreboard.ts`) is the single definition of what a task counts as. `UntouchedVerifiedPrs` counts PRs with no in-task touchpoints (approvals, nudges), not commits by people. `TimeToVerifiedPrSeconds` is created → task finished (`leadTimeS`, `scoreboard.ts:361`), not → PR opened. The docs list "work a person finished by hand" as not counted and say it needs the commit authors (`docs/design/OBSERVABILITY.md:292`), and tokens as left out on purpose (`:308`).

### What I built: record each fact once, at the step that knows it; compute in one pure function

| Metric | Fact | Recorded by | Code |
|---|---|---|---|
| Share of agent PRs merged with no human edits | `pr_human_commits` | Hourly PR sweep, in the same once-only write as the final PR state | `pr-outcome.ts`: query reads `commits(last: 100)` with authors (line 58). `humanCommitsOf` (246): a commit counts as human if any author is not the agent's git identity `bgagent@noreply.github.com` (set in `agent/src/repo.py:350-352` and `pipeline.py:1324-1325`). Merge commits are skipped. More than 100 commits, or a missing list, gives `null` (unknown), never 0. |
| Cost per merged PR | `cost_usd` (exists) | Agent, at terminal write | Summed per PR key `owner/repo#number`, over every task that touched it, failed attempts included |
| Tokens per user and per agent per week | `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` | Agent, at terminal write | `agent/src/task_state.py` `_token_updates` (232). They were already in the result dict (`pipeline.py` `_agent_result_fields`) but `write_terminal` dropped them. Kept in a helper so `write_terminal`'s `noqa: C901` ceiling does not grow. |
| Time from submit to first PR | `pr_opened_at` | Agent, at the `pr_created` milestone | `task_state.py` `write_pr_opened` (249): `SET pr_opened_at = if_not_exists(pr_opened_at, :t)`, so the first PR wins. Called at `pipeline.py:1725`. |

`code/abca/cdk/src/handlers/shared/value-metrics.ts` `buildValueReport` (line 176) computes all four from TaskRecords. No AWS client, no clock (`now` is passed in).

Why this split: the agent knows tokens and the PR moment; GitHub knows who committed; aggregation runs outside the agent, so a crashed agent can't corrupt a number, and it can be recomputed.

### Not counting twice, and late merges

- A retry or a follow-up on the same PR: the PR is counted once by its key; cost adds up every task on it.
- The same record read twice (stream redelivery, overlapping scan pages): de-duplicated by `task_id`.
- A PR merged after an early count: merge numbers are reported per submit-week cohort and marked `mature` only 14 days after the week ends. A merge on day 10 updates its own cohort instead of being lost.
- Unknown is kept apart from no: a merged PR whose commit list could not be read is in `mergedUnknownEdits`, not in either side of the share.

### Which numbers can mislead, and what to put beside cost

- "Merged with no human edits" rewards small, safe PRs, and a reviewer can fix the code in a later PR. Put revert / fix-forward within 30 days next to it.
- "Cost per merged PR" says nothing about value: a $2 typo fix beats a $40 feature. Two versions (per PR, and fleet = all spend / merged PRs) because the per-PR one hides work that never produced a PR.
- Tokens are activity, not output. Cache reads cost much less than fresh input, so they are kept apart.
- "Time to first PR" rewards a fast wrong PR. Pair it with change requests per PR (already recorded as `pr_changes_requested`).
- Beside cost: reviewer time, change requests, revert rate, incidents linked to agent PRs.

### Tests

- `test/handlers/shared/pr-human-commits.test.ts` (10): agent-only → 0, co-authored by a person → 1, merge commit skipped, too many commits → unknown, final write includes / leaves out the field.
- `test/handlers/shared/value-metrics.test.ts` (14): ISO-week edges (year boundary, Sunday night vs Monday), follow-up on the same PR, `cost_usd` stored as a string, duplicates, cohort maturity, clock skew, tokens only from tasks that have them.
- `agent/tests/test_task_state.py` (+4): token totals written as numbers, bad values skipped, `pr_opened_at` set-once expression, failure does not raise.
- Existing suites still pass: `pr-outcome.test.ts` (3 small edits: the query text, and `humanCommits: null` in two expected snapshots), `sweep-pr-outcomes.test.ts`, `scoreboard.test.ts`, agent `test_pipeline*.py`.

### Not done (next)

Showing these on the console and `bgagent stats` touches the seven places listed in `scoreboard.ts:31-44` plus the CLI and web type mirrors. Per-user numbers stay in DynamoDB/API, not CloudWatch dimensions, because user ids would explode metric cardinality and cost.

---

## P2. "The agent gave a wrong answer at 3:10 pm yesterday"

### What exists

- ABCA: a correlation envelope on logs and events (`docs/design/OBSERVABILITY.md:56-88`), `otel_trace_id` on the TaskRecord, a replay bundle (`GET /v1/tasks/{id}/replay`), and `bgagent watch / events / replay / trace`. Its own docs say there is no single trace root across orchestrator and agent (`OBSERVABILITY.md:72`).
- Agentic platform (where a chat answer comes from): close to nothing.
  - `core/middleware/telemetry_middleware.py` exists but nothing registers it (no other reference in `src/`).
  - The container starts plain `uvicorn` (`agent/agentic_chat/Dockerfile:40`), not under OpenTelemetry auto-instrumentation.
  - LiteLLM has `disable_spend_logs: true` (`k8s/helm/charts/litellm/templates/configmap.yaml:64`).
  - No request id, and no record of what was sent to the model.
  - From U2: one Agent object per process keeps history across users, so the model's input cannot be rebuilt from the request alone.

### What I built (platform, patch `agentic-platform/0001`)

| Piece | File (`code/agentic-platform/src/agentic_platform/...`) |
|---|---|
| Trace id per request: accept a valid W3C `traceparent` or start one; bind the verified user; return `traceparent` and `X-Request-Id` | `core/middleware/trace_context_middleware.py`, registered in `core/middleware/configure_middleware.py:29` (inside auth, so the user is known) |
| One JSON "hop" record per step, with `trace_id`, `user_id`, `session_id`, agent and version. Payloads are hashed in the log; the full payload goes only to a `PayloadStore` (S3 in production; local dir in tests) | `core/observability/request_trace.py` `record_hop` (195) |
| Memory and retrieval gateway calls carry the trace headers and record path, status, latency, response hash. The bearer token is never recorded. | `request_trace.py` `traced_post` (234), used in `core/client/memory_gateway/memory_gateway_client.py` and `retrieval_gateway_client.py` |
| Model call: the EXACT request body (model, params, full message list, tool specs) recorded as `llm.request`; stop reason, tool calls asked for, tokens, latency as `llm.response`. Sends trace headers, `user` and `metadata.trace_id` to the LLM gateway. | `agent/agentic_chat/agent/traced_model.py` `TracedOpenAIModel` (35) |
| Tool calls: name, input, status, latency | `traced_model.py` `ToolTraceHooks` (93), Strands Before/AfterToolCallEvent |
| "User X at 3:10 pm" → trace ids | `request_trace.py` `find_traces` (260), same as a Logs Insights query on `kind = "http.request" and user_id = ...` |
| Replay | `core/observability/replay.py` `replay_model_call` (87) |

### Replaying safely

1. Load the recorded model input from the store, and refuse it if its sha256 differs from the one in the log.
2. Re-send it, non-streaming, to a client you pass in (a sandbox key), N times, because model output varies.
3. Never run tools. The replay only compares which tool calls the model asks for and what text it returns.
4. Change one input at a time (`override`), e.g. drop the leaked history or set temperature 0, to find the cause.

### Tests (27, `tests/unit/core/observability/test_request_trace.py`, `tests/unit/agent/agentic_chat/test_traced_model.py`)

- Valid / invalid `traceparent` (all-zero ids, reserved version, short id); a client's unsafe request id is replaced.
- A payload with a card number: not in the log, only in the store; the store refuses `../` keys.
- Memory gateway call carries the same trace id; no `Authorization` in the record.
- Through the real middleware stack: response headers, user bound, caller's trace continued, `find_traces`.
- 10 concurrent requests through the middleware: 10 trace ids, each with its own records numbered 1..5.
- Real Strands Agent with a fake gateway: model → tool → model are all in one trace; the gateway got the trace headers, `user` and `metadata`.
- The recorded input of user B contains user A's message: the U2 shared-history bug, made visible.
- Replay sends the exact recorded messages and does not call the `refund` tool again; replay with one input changed; replay refuses a tampered payload.

Existing platform unit suite: 9 failures and 4 collection errors at `d94cc2fe` before my change, the same 9 and 4 after (163 → 190 passing).

### What can go wrong / is still missing

- Storing every prompt is costly and holds personal data: sample (keep all errors and thumbs-down, a share of the rest), short retention, restricted access, redaction before engineers see it.
- `user` and `metadata` are the fields LiteLLM's proxy reads for per-user spend logs, but spend logs are off in this deployment, and I did not test against a running LiteLLM proxy.
- The `http.request` record is written when the response starts; for `/stream`, `llm.response` marks the end.
- Turning on OpenTelemetry auto-instrumentation (`opentelemetry-instrument`) would add spans under the same trace id; it is not needed for the records above.

# Physarum take-home: code

Avish Santhosh, final-round take-home, 9 December 2026.

The code is written as patches against the two repositories in the assignment, so every change can be read as a diff against the exact commit it was made on.

| Repo | Base commit |
|---|---|
| ABCA, `aws-samples/sample-autonomous-cloud-coding-agents` | `681770d5095e21c805d9678d94a9b2ccdc8b8e03` (main on 4 Dec 2026; the PDF does not pin ABCA) |
| Agentic platform, `aws-samples/sample-agentic-platform` | `d94cc2fe58f530e47a1c51e032fa30f269690198` (pinned in the PDF) |

## Layout

```
update-2/
  ANSWERS.md                    E1, E4, P2: where each change plugs in, data and API shapes, tests, what can go wrong
  patches/abca/                 3 commits (git format-patch): E1 (2), E4 (1)
  patches/agentic-platform/     1 commit: P2
  code/                         the NEW files from those patches, for reading on GitHub
                                (changes to existing files are only in the patches)
scripts/
  apply-and-test.sh             clone both repos at the base commits, apply the patches, run the tests
```

## Run it

Needs git, Node 22 with corepack (yarn 1) and uv. No AWS account: DynamoDB, GitHub and the model are faked in-process.

```bash
./scripts/apply-and-test.sh            # clones into ./work
```

Result on a fresh clone (9 Dec 2026):

| Part | Tests |
|---|---|
| ABCA cdk: E1 + E4 new tests, and the existing suites they touch (create-task, pr-outcome, orchestration-reconciler) | 7 suites, 325 passed |
| ABCA agent: `tests/test_task_state.py` | 74 passed |
| Agentic platform: P2 tests | 27 passed |

Also checked, not in the script (slow): ABCA `test/stacks/agent.test.ts` and `test/stacks/microvm-managed-image-nag.test.ts` pass; `tsc` typecheck and eslint are clean on the changed files; the platform's full unit suite has the same 9 failures and 4 collection errors before and after the patch (163 → 190 passing).

## Summary

- **E1**: `POST /v1/task-graphs` connects an API to ABCA's existing dependency executor (`declarativeGraphSource` had no caller). B starts from A's branch; a failed A skips B; a cycle is rejected; replays and racing reconcilers start B once.
- **E4**: records the facts each metric needs at the step that knows them (who committed on the PR, first-PR time, token totals), and computes the four numbers in one pure function with explicit rules against double counting.
- **P2**: one trace id from the chat request through the gateways, the model call and the tools; model input and output recorded (hashed in logs, stored separately); a replay that re-sends the exact recorded input and never runs tools.

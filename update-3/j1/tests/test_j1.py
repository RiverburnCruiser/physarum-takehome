"""J1: the three tests I would ask for before trusting
"depends_on + a scheduled function every minute that scans all tasks and starts
any whose dependencies are COMPLETED".

Each test runs against the AI's design (depsched/naive.py, expected to fail) and
against my changed version (depsched/fixed.py). DynamoDB is moto: real boto3
calls, conditional writes and a sparse GSI are enforced.
"""
import threading

import pytest

from conftest import SCHEDULERS, put_task


# --- Test 1: two overlapping runs must start B once --------------------------------
@pytest.mark.parametrize("sched", SCHEDULERS)
def test_two_overlapping_runs_start_b_exactly_once(sched, tbl, launcher, monkeypatch):
    """A run that takes longer than a minute overlaps the next one, and EventBridge
    delivers at least once. Both runs read "A COMPLETED, B WAITING" before either
    writes. B must still start once: one branch, one PR, one bill."""
    put_task(tbl, "A", "COMPLETED", build_passed=True)
    put_task(tbl, "B", "WAITING", depends_on=["A"])

    both_have_read = threading.Barrier(2, timeout=10)
    real_find_ready = sched.find_ready
    first_read = threading.local()

    def find_ready_then_wait(t):
        ready = real_find_ready(t)
        if not getattr(first_read, "done", False):
            first_read.done = True
            both_have_read.wait()  # force the overlap: nobody writes until both have read
        return ready

    monkeypatch.setattr(sched, "find_ready", find_ready_then_wait)
    runs = [threading.Thread(target=sched.tick, args=(launcher, tbl)) for _ in range(2)]
    for r in runs:
        r.start()
    for r in runs:
        r.join()

    assert len(launcher.runs_of("B")) == 1
    assert tbl.get_item(Key={"task_id": "B"})["Item"]["status"] == "SUBMITTED"


# --- Test 2: what "A is finished" means --------------------------------------------
# (A's end state, B's finish_rule) -> what must happen to B after ONE run.
# C depends on B, so a skip must reach C too, not leave it waiting forever.
CASES = {
    "A failed":                          ({"status": "FAILED"}, "pr_opened", "SKIPPED", None),
    "A cancelled":                       ({"status": "CANCELLED"}, "pr_opened", "SKIPPED", None),
    "A timed out":                       ({"status": "TIMED_OUT"}, "pr_opened", "SKIPPED", None),
    "A COMPLETED, build failed":         ({"status": "COMPLETED", "build_passed": False}, "pr_opened", "SKIPPED", None),
    "rule merged, A's PR still open":    ({"status": "COMPLETED", "build_passed": True, "pr_state": "open"}, "merged", "WAITING", None),
    "rule merged, A's PR closed":        ({"status": "COMPLETED", "build_passed": True, "pr_state": "closed"}, "merged", "SKIPPED", None),
    "rule pr_opened, A's PR open":       ({"status": "COMPLETED", "build_passed": True, "pr_state": "open"}, "pr_opened", "SUBMITTED", "bgagent/A"),
    "rule merged, A's PR merged":        ({"status": "COMPLETED", "build_passed": True, "pr_state": "merged"}, "merged", "SUBMITTED", "main"),
}


@pytest.mark.parametrize("sched", SCHEDULERS)
@pytest.mark.parametrize("case", list(CASES))
def test_b_starts_only_when_a_is_finished_the_way_b_needs(sched, case, tbl, launcher):
    a_end, rule, want_b, want_base = CASES[case]
    put_task(tbl, "A", **a_end)
    put_task(tbl, "B", "WAITING", depends_on=["A"], finish_rule=rule)
    put_task(tbl, "C", "WAITING", depends_on=["B"])

    sched.tick(launcher, tbl)

    b = tbl.get_item(Key={"task_id": "B"})["Item"]
    c = tbl.get_item(Key={"task_id": "C"})["Item"]
    assert b["status"] == want_b
    assert len(launcher.runs_of("B")) == (1 if want_b == "SUBMITTED" else 0)
    if want_b == "SUBMITTED":
        assert b.get("base_branch") == want_base == launcher.runs_of("B")[0]["base_branch"]
    if want_b == "SKIPPED":
        assert "A" in b["skip_reason"]       # the user is told why
        assert c["status"] == "SKIPPED"       # and nothing downstream waits forever
    else:
        assert c["status"] == "WAITING"
    assert launcher.runs_of("C") == []


# --- Test 3: the work per run must not grow with the number of old tasks ----------
@pytest.mark.parametrize("sched", SCHEDULERS)
def test_one_run_reads_only_waiting_tasks_and_their_dependencies(sched, tbl, launcher):
    """2,000 finished tasks from past weeks, 1 task waiting on 1 dependency.
    Counts items DynamoDB examined (ScannedCount for Scan/Query, 1 per GetItem):
    that is what a run pays for and what makes it time out as the table grows."""
    with tbl.batch_writer() as w:
        for i in range(2000):
            w.put_item(Item={"task_id": f"old-{i:04d}", "status": "COMPLETED", "user_id": "u1",
                             "depends_on": [], "build_passed": True})
    put_task(tbl, "A", "COMPLETED", build_passed=True)
    put_task(tbl, "B", "WAITING", depends_on=["A"])

    examined = []

    def count(model, parsed, **_):
        if model.name in ("Scan", "Query"):
            examined.append(parsed.get("ScannedCount", 0))
        elif model.name == "GetItem":
            examined.append(1 if "Item" in parsed else 0)

    tbl.meta.client.meta.events.register("after-call.dynamodb", count)
    sched.tick(launcher, tbl)

    assert len(launcher.runs_of("B")) == 1
    assert sum(examined) <= 2, f"examined {sum(examined)} items for 1 waiting task"

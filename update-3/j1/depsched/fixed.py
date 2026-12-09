"""What I would keep and change in the AI's answer.

Kept: depends_on as the input, a periodic sweep.
Changed (each mirrors ABCA at 681770d):
  1. Read only WAITING tasks, through a sparse index (waiting_shard exists only
     while WAITING), not a scan of every task ever. In production the primary
     trigger is the TaskTable stream (ABCA: orchestration-reconciler.ts) and
     this sweep is the backstop (ABCA: reconcile-stranded-orchestrations.ts).
  2. Claim before starting: a conditional update WAITING -> RELEASING. Only the
     winner calls the launcher, with an idempotency key.
     (ABCA: orchestration-release.ts:456 claim, :429-432 key, :520 create.)
  3. "Done" is explicit: COMPLETED with a passing build, plus the task's
     finish_rule ("pr_opened" or "merged").
     (ABCA: orchestration-reconcile.ts:84-85 isSuccess.)
  4. A failed dependency skips the task (and, on the next pass, its own
     dependents) with a reason, instead of leaving it WAITING forever.
     (ABCA: orchestration-reconcile.ts:151-162.)
  5. The start branch is decided: one dependency under pr_opened -> stack on its
     branch; merged, or several dependencies -> the default branch.
     (ABCA: orchestration-base-branch.ts:73 selectBaseBranch.)
"""
from botocore.exceptions import ClientError

from .table import DEFAULT_BRANCH, WAITING_INDEX, table as _table

BAD_END = {"FAILED", "CANCELLED", "TIMED_OUT", "SKIPPED"}


def find_waiting(tbl) -> list[dict]:
    items, kwargs = [], {}
    while True:
        page = tbl.query(IndexName=WAITING_INDEX,
                         KeyConditionExpression="waiting_shard = :w",
                         ExpressionAttributeValues={":w": "W"}, **kwargs)
        items += page["Items"]
        if "LastEvaluatedKey" not in page:
            return items
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def dependency_state(dep: dict, finish_rule: str) -> str:
    """'done', 'failed' or 'wait' for one dependency."""
    s = dep["status"]
    if s in BAD_END or (s == "COMPLETED" and dep.get("build_passed") is False):
        return "failed"
    if s != "COMPLETED":
        return "wait"
    if finish_rule == "merged":
        pr = dep.get("pr_state")
        return "done" if pr == "merged" else "failed" if pr == "closed" else "wait"
    return "done"  # pr_opened: COMPLETED with a passing build (ABCA's rule today)


def base_branch(task: dict, deps: list[dict]) -> str:
    if len(deps) == 1 and task.get("finish_rule", "pr_opened") == "pr_opened":
        return deps[0]["branch_name"]
    return DEFAULT_BRANCH  # merged: A's code is on main; several deps: merge them on top


def _claim(tbl, task_id: str, new_status: str, extra: dict) -> bool:
    """WAITING -> new_status, only if still WAITING. Leaves the sparse index."""
    sets = ", ".join(f"{k} = :{k}" for k in extra)
    try:
        tbl.update_item(
            Key={"task_id": task_id},
            UpdateExpression=f"SET #s = :new{', ' + sets if sets else ''} REMOVE waiting_shard",
            ConditionExpression="#s = :waiting",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={":new": new_status, ":waiting": "WAITING",
                                       **{f":{k}": v for k, v in extra.items()}})
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False  # another sweep (or the stream handler) got there first
        raise


def find_ready(tbl) -> list[tuple[dict, str, str | None]]:
    """[(task, 'start' | 'skip', base_branch or skip_reason)] for WAITING tasks that can move."""
    out = []
    for task in find_waiting(tbl):
        rule = task.get("finish_rule", "pr_opened")
        deps = [tbl.get_item(Key={"task_id": d}, ConsistentRead=True).get("Item")
                for d in task.get("depends_on", [])]
        if any(d is None for d in deps):
            out.append((task, "skip", "unknown dependency"))
            continue
        states = [dependency_state(d, rule) for d in deps]
        if "failed" in states:
            bad = deps[states.index("failed")]
            out.append((task, "skip", f"dependency {bad['task_id']} ended {bad['status']}"
                        f"{' with a failed build' if bad.get('build_passed') is False else ''}"
                        f"{' (PR closed)' if bad.get('pr_state') == 'closed' else ''}"))
        elif all(s == "done" for s in states):
            out.append((task, "start", base_branch(task, deps)))
    return out


def tick(launcher, tbl=None, max_passes: int = 10) -> None:
    """One scheduled run. Repeats while something moved, so a skip reaches A->B->C in one run."""
    tbl = tbl or _table()
    for _ in range(max_passes):
        moved = False
        for task, action, detail in find_ready(tbl):
            if action == "skip":
                moved |= _claim(tbl, task["task_id"], "SKIPPED", {"skip_reason": detail})
            elif _claim(tbl, task["task_id"], "RELEASING", {"base_branch": detail}):
                launcher.start({**task, "base_branch": detail}, idempotency_key=task["task_id"])
                tbl.update_item(Key={"task_id": task["task_id"]},
                                UpdateExpression="SET #s = :s",
                                ExpressionAttributeNames={"#s": "status"},
                                ExpressionAttributeValues={":s": "SUBMITTED"})
                moved = True
        if not moved:
            return

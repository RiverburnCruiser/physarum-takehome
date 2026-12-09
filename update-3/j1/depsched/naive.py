"""The AI tool's answer, implemented as written.

"Add a depends_on list to each task. Run a scheduled function every minute that
scans all tasks and starts any whose dependencies are COMPLETED."
"""
from .table import table as _table


def scan_all(tbl) -> list[dict]:
    items, kwargs = [], {}
    while True:
        page = tbl.scan(**kwargs)
        items += page["Items"]
        if "LastEvaluatedKey" not in page:
            return items
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def find_ready(tbl) -> list[dict]:
    tasks = scan_all(tbl)
    status = {t["task_id"]: t["status"] for t in tasks}
    return [t for t in tasks
            if t["status"] == "WAITING"
            and all(status.get(d) == "COMPLETED" for d in t.get("depends_on", []))]


def tick(launcher, tbl=None) -> None:
    """One scheduled run (EventBridge, every minute)."""
    tbl = tbl or _table()
    for task in find_ready(tbl):
        launcher.start(task)                                    # agent run, branch, PR
        tbl.update_item(Key={"task_id": task["task_id"]},       # unconditional write
                        UpdateExpression="SET #s = :s",
                        ExpressionAttributeNames={"#s": "status"},
                        ExpressionAttributeValues={":s": "SUBMITTED"})

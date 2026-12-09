import os
import threading

import boto3
import pytest
from moto import mock_aws

from depsched import fixed, naive
from depsched.table import create_table, table

# The AI's design is expected to FAIL each test (strict: if it ever passes, the run goes red).
SCHEDULERS = [
    pytest.param(naive, id="ai_proposal",
                 marks=pytest.mark.xfail(strict=True, reason="the AI's design, as written")),
    pytest.param(fixed, id="fixed"),
]


@pytest.fixture
def tbl():
    os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
    os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
    os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
    with mock_aws():
        create_table(boto3.client("dynamodb"))
        tbl = table()
        _one_request_at_a_time(tbl.meta.client)
        yield tbl


def _one_request_at_a_time(client):
    """Real DynamoDB checks a ConditionExpression and writes the item atomically.
    moto runs in-process and does not lock between the check and the write, so two
    threads can both pass the same condition. Serialising requests restores
    DynamoDB's per-item atomicity; it does not order the two runs (the barrier in
    test 1 still makes both read before either writes)."""
    lock = threading.Lock()
    real = client._make_api_call

    def locked(*args, **kwargs):
        with lock:
            return real(*args, **kwargs)

    client._make_api_call = locked


class FakeLauncher:
    """Stands in for createTaskCore + compute: every call is one agent run (a branch, a PR, money)."""

    def __init__(self):
        self.started: list[dict] = []
        self._lock = threading.Lock()

    def start(self, task, idempotency_key=None):
        with self._lock:
            self.started.append({"task_id": task["task_id"], "base_branch": task.get("base_branch")})

    def runs_of(self, task_id):
        return [s for s in self.started if s["task_id"] == task_id]


@pytest.fixture
def launcher():
    return FakeLauncher()


def put_task(tbl, task_id, status, **attrs):
    item = {"task_id": task_id, "status": status, "user_id": "u1",
            "branch_name": f"bgagent/{task_id}", "depends_on": [], **attrs}
    if status == "WAITING":
        item["waiting_shard"] = "W"
    tbl.put_item(Item=item)

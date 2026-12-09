"""The task table both schedulers read and write (real boto3 calls; tests run it on moto).

One item per task:
  task_id        PK
  user_id
  status         WAITING | SUBMITTED | RUNNING | COMPLETED | FAILED | CANCELLED | TIMED_OUT
                 (+ RELEASING and SKIPPED, written only by fixed.py)
  depends_on     list of task_ids
  finish_rule    when a dependency counts as done for THIS task: "pr_opened" (default) or "merged"
  build_passed   set when the task ends (ABCA can write COMPLETED with build_passed=false)
  pr_state       "open" | "merged" | "closed", updated later by a PR sweep
  branch_name    the task's own branch
  base_branch    branch the task starts from (set when it is started)
  waiting_shard  present ONLY while status is WAITING -> sparse index "waiting" (fixed.py)
"""
import boto3

TABLE = "Tasks"
WAITING_INDEX = "waiting"
DEFAULT_BRANCH = "main"
TERMINAL = {"COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT", "SKIPPED"}


def create_table(ddb_client) -> None:
    ddb_client.create_table(
        TableName=TABLE,
        BillingMode="PAY_PER_REQUEST",
        AttributeDefinitions=[
            {"AttributeName": "task_id", "AttributeType": "S"},
            {"AttributeName": "waiting_shard", "AttributeType": "S"},
        ],
        KeySchema=[{"AttributeName": "task_id", "KeyType": "HASH"}],
        GlobalSecondaryIndexes=[{
            "IndexName": WAITING_INDEX,
            "KeySchema": [{"AttributeName": "waiting_shard", "KeyType": "HASH"},
                          {"AttributeName": "task_id", "KeyType": "RANGE"}],
            "Projection": {"ProjectionType": "ALL"},
        }],
    )


def table(ddb_resource=None):
    return (ddb_resource or boto3.resource("dynamodb")).Table(TABLE)

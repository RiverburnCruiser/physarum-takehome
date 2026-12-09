"""J1: two schedulers for "start task B when its dependencies are done".

naive.py  the AI tool's proposal, as written: every minute, scan all tasks and
          start any whose depends_on are all COMPLETED.
fixed.py  what I would keep and change (same depends_on input, same periodic
          sweep), following ABCA's orchestration executor.

Both use the same DynamoDB table (table.py) and the same launcher interface,
so tests/test_j1.py runs the same three tests against both.
"""

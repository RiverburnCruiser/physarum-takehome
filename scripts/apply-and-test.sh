#!/usr/bin/env bash
# Clone both upstream repositories at the commits this work is based on, apply
# the patches from update-2/patches, and run the tests that cover the changes.
#
# Needs: git, node 22 + corepack (yarn 1), uv. No AWS account: every test runs
# offline (DynamoDB, GitHub and the model are faked in-process).
#
#   ./scripts/apply-and-test.sh [workdir]      (default: ./work)
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WORK=${1:-"$HERE/work"}
ABCA_SHA=681770d5095e21c805d9678d94a9b2ccdc8b8e03       # ABCA main on 4 Dec 2026 (the PDF does not pin ABCA)
PLAT_SHA=d94cc2fe58f530e47a1c51e032fa30f269690198       # pinned in the assignment PDF
mkdir -p "$WORK"

apply() { # repo-url dir sha patch-dir
  if [ ! -d "$WORK/$2" ]; then git clone -q "$1" "$WORK/$2"; fi
  git -C "$WORK/$2" checkout -q -f "$3"
  git -C "$WORK/$2" -c user.name=apply -c user.email=apply@example.invalid am -q --3way "$HERE/update-2/patches/$4"/*.patch
  echo "== $2: $(git -C "$WORK/$2" log --oneline "$3"..HEAD | wc -l) commits applied on ${3:0:7}"
}

apply https://github.com/aws-samples/sample-autonomous-cloud-coding-agents abca "$ABCA_SHA" abca
apply https://github.com/aws-samples/sample-agentic-platform agentic-platform "$PLAT_SHA" agentic-platform

echo "== ABCA cdk (E1, E4)"
( cd "$WORK/abca" && corepack enable >/dev/null 2>&1 || true; yarn install --frozen-lockfile --silent )
( cd "$WORK/abca/cdk" && npx jest --coverage=false \
    test/handlers/create-task-graph.test.ts \
    test/constructs/task-api-task-graphs.test.ts \
    test/handlers/shared/pr-human-commits.test.ts \
    test/handlers/shared/value-metrics.test.ts \
    test/handlers/shared/pr-outcome.test.ts \
    test/handlers/create-task.test.ts \
    test/handlers/orchestration-reconciler.test.ts )

echo "== ABCA agent (E4)"
( cd "$WORK/abca/agent" && uv sync --frozen -q && uv run --frozen pytest -q -p no:cacheprovider --no-cov tests/test_task_state.py )

echo "== agentic platform (P2)"
( cd "$WORK/agentic-platform" && uv sync --frozen -q && uv run --frozen pytest -q -p no:cacheprovider \
    tests/unit/core/observability tests/unit/agent/agentic_chat )

echo "== all done"

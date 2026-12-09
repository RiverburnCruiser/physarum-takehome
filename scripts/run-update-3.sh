#!/usr/bin/env bash
# Run the J1 tests (Update 3). Needs Python 3.11+. No AWS account: DynamoDB is moto, in-process.
#
#   ./scripts/run-update-3.sh
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE/update-3/j1"
python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt
.venv/bin/python -m pytest -v

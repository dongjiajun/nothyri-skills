#!/usr/bin/env python3
# @guardrails-version 2.0
"""Starter unit verifying engineering-index.md links, golden paths, and optional counters.

Copy into target repo as `scripts/guardrails/checks/check_index_sync.py`.
Works both via `check_runner.py` and directly (`python checks/check_index_sync.py`).
"""

import shutil
import sys
import tempfile
from pathlib import Path
from typing import Dict

GUARDRAILS_DIR = Path(__file__).resolve().parent.parent
if str(GUARDRAILS_DIR) not in sys.path:
    sys.path.insert(0, str(GUARDRAILS_DIR))

from check_runner import find_git_root, parse_cli_args, verify_index_markdown  # noqa: E402

UNIT_NAME = "check_index_sync"


def resolve_index_file(project_root: Path) -> Path:
    docs_idx = project_root / "docs" / "ai-context" / "engineering-index.md"
    return docs_idx if docs_idx.exists() else project_root / "scripts" / "guardrails" / "engineering-index.md"


def run_self_test() -> int:
    tmp_dir = Path(tempfile.mkdtemp(prefix="check-index-sync-py-"))
    try:
        repo = tmp_dir / "repo"
        (repo / "docs" / "ai-context").mkdir(parents=True)
        (repo / "src").mkdir(parents=True)
        (repo / "src" / "sample.py").write_text("VALUE = 1\n", encoding="utf-8")
        idx = repo / "docs" / "ai-context" / "engineering-index.md"

        idx.write_text(
            "# Index\n[Sample](../../src/sample.py)\n"
            "<!-- GUARDRAIL: golden-path=src/sample.py -->\n"
            "<!-- GUARDRAIL: modules=1 -->\n",
            encoding="utf-8",
        )
        if verify_index_markdown(repo, idx, {"modules": 1})[0]:
            raise AssertionError("Expected 0 violations on valid index")

        idx.write_text("# Index\n[Missing](./missing.md)\n<!-- GUARDRAIL: typo=1 -->\n```md\n", encoding="utf-8")
        if len(verify_index_markdown(repo, idx, {"modules": 1})[0]) != 3:
            raise AssertionError("Expected 3 violations (broken link + unknown counter + unclosed fence)")

        idx.write_text("# Empty\n", encoding="utf-8")
        if verify_index_markdown(repo, idx, {})[0][0].rule_id != "index-empty-checks":
            raise AssertionError("Expected empty index to fail with index-empty-checks")

        outside_idx = tmp_dir / "outside-index.md"
        outside_idx.write_text("# Outside\n[Sample](repo/src/sample.py)\n", encoding="utf-8")
        if verify_index_markdown(repo, outside_idx, {})[0][0].rule_id != "index-outside-root":
            raise AssertionError("Expected index outside root to fail with index-outside-root")

        print(f"[PASS] {UNIT_NAME} self-test OK")
        return 0
    except Exception as exc:  # noqa: BLE001
        print(f"[FAIL] {UNIT_NAME}-self-test — {exc}", file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def main() -> int:
    try:
        opts = parse_cli_args(sys.argv[1:], allow_runner_flags=False, allow_baseline_flags=True)
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2
    if opts.self_test:
        return run_self_test()

    project_root = GUARDRAILS_DIR.parent.parent
    security_root = find_git_root(GUARDRAILS_DIR, project_root)
    index_file = resolve_index_file(project_root)

    # Register project-specific counters here when adding <!-- GUARDRAIL: key=N -->
    counters: Dict[str, int] = {}
    violations, checked = verify_index_markdown(security_root, index_file, counters)
    for v in violations:
        print(v.format())
    if violations:
        return 1
    print(f"[PASS] {UNIT_NAME} ({checked} items checked)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

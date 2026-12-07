#!/usr/bin/env python3
# @guardrails-version 3.1.0
# @guardrails-managed
"""Starter unit verifying engineering-index.md links, golden paths, and optional counters.

Copy into target repo as `scripts/guardrails/checks/check_index_sync.py`.
Works both via `check_runner.py` and directly (`python checks/check_index_sync.py`).
"""

import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Dict, List, Optional, Pattern, Tuple

GUARDRAILS_DIR = Path(__file__).resolve().parent.parent
if str(GUARDRAILS_DIR) not in sys.path:
    sys.path.insert(0, str(GUARDRAILS_DIR))

from check_runner import (  # noqa: E402
    DEFAULT_IGNORED_DIRS,
    Violation,
    find_git_root,
    is_within_root,
    normalize_path,
    parse_cli_args,
    read_manifest,
    verify_index_markdown,
)

UNIT_NAME = "check_index_sync"
COUNTER_EDIT_RE = re.compile(r"<!--(\s*GUARDRAIL:\s*)([a-zA-Z0-9_-]+)=(\d+)(\s*)-->")


def resolve_index_file(project_root: Path) -> Path:
    docs_idx = project_root / "docs" / "ai-context" / "engineering-index.md"
    return docs_idx if docs_idx.exists() else project_root / "scripts" / "guardrails" / "engineering-index.md"


def _compile_glob(pattern: str) -> Optional[Pattern[str]]:
    p = normalize_path(pattern.strip()).lstrip("/")
    if p.startswith("./"):
        p = p[2:]
    if not p or ".." in p.split("/"):
        return None
    rx_parts: List[str] = ["^"]
    i = 0
    while i < len(p):
        if p[i : i + 3] == "**/" and (i == 0 or p[i - 1] == "/"):
            rx_parts.append("(?:.+/)?")
            i += 3
        elif p[i : i + 2] == "**":
            rx_parts.append(".*")
            i += 2
        elif p[i] == "*":
            rx_parts.append("[^/]*")
            i += 1
        elif p[i] == "?":
            rx_parts.append("[^/]")
            i += 1
        else:
            rx_parts.append(re.escape(p[i]))
            i += 1
    rx_parts.append("$")
    return re.compile("".join(rx_parts))


def _walk_repo_files(security_root: Path) -> List[str]:
    files: List[str] = []
    if not security_root.exists() or security_root.is_symlink() or not security_root.is_dir():
        return files
    real_root = security_root.resolve()

    def walk(cur: Path) -> None:
        for entry in cur.iterdir():
            if entry.is_symlink():
                continue
            if entry.is_dir():
                if entry.name not in DEFAULT_IGNORED_DIRS and is_within_root(entry.resolve(), real_root):
                    walk(entry)
            elif entry.is_file() and is_within_root(entry.resolve(), real_root):
                files.append(normalize_path(os.path.relpath(str(entry), str(security_root))))

    walk(security_root)
    return files


def resolve_manifest_counters(security_root: Path) -> Dict[str, int]:
    raw = read_manifest(security_root).get("counters")
    if not isinstance(raw, dict):
        return {}
    compiled: List[Tuple[str, Optional[Pattern[str]]]] = []
    for key, pattern in raw.items():
        if isinstance(key, str) and isinstance(pattern, str) and pattern.strip():
            compiled.append((key, _compile_glob(pattern)))
    if not compiled:
        return {}
    files = _walk_repo_files(security_root)
    return {
        key: sum(1 for f in files if rx.match(f)) if rx is not None else 0
        for key, rx in compiled
    }


def _update_fence(trimmed: str, fence: Optional[Tuple[str, int]]) -> Optional[Tuple[str, int]]:
    m = re.match(r"^(`{3,}|~{3,})(.*)$", trimmed)
    if fence is None:
        if not m:
            return None
        return None if m.group(1)[0] == "`" and m.group(1) in m.group(2) else (m.group(1)[0], len(m.group(1)))
    if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= fence[1] and not m.group(2).strip():
        return None
    return fence


def fix_index_counters(security_root: Path, index_file: Path, counts_map: Dict[str, int]) -> int:
    norm_root = Path(os.path.abspath(str(security_root)))
    norm_idx = Path(os.path.abspath(str(index_file)))
    if not norm_idx.exists() or norm_idx.is_symlink() or not norm_idx.is_file():
        return 0
    real_root, real_idx = norm_root.resolve(), norm_idx.resolve()
    if not is_within_root(norm_idx, norm_root) or not is_within_root(real_idx, real_root):
        return 0

    raw = real_idx.read_text(encoding="utf-8", errors="replace")
    parts = re.split(r"(\r?\n)", raw)
    fence: Optional[Tuple[str, int]] = None
    updated = 0

    def repl(m: re.Match) -> str:
        nonlocal updated
        key = m.group(2)
        if key not in counts_map or int(m.group(3)) == counts_map[key]:
            return m.group(0)
        updated += 1
        return f"<!--{m.group(1)}{key}={counts_map[key]}{m.group(4)}-->"

    for i in range(0, len(parts), 2):
        line = parts[i]
        next_fence = _update_fence(line.strip(), fence)
        if fence is None and next_fence is not None:
            fence = next_fence
            continue
        if fence is not None:
            fence = next_fence
            continue
        segs = re.split(r"(`[^`\r\n]+`)", line)
        for j in range(0, len(segs), 2):
            segs[j] = COUNTER_EDIT_RE.sub(repl, segs[j])
        parts[i] = "".join(segs)

    if updated > 0:
        with real_idx.open("w", encoding="utf-8", newline="") as fh:
            fh.write("".join(parts))
    return updated


def run_self_test() -> int:
    rx = _compile_glob("src/**/*.py")
    assert rx is not None and rx.match("src/a.py")
    assert parse_cli_args(["--fix"], allow_runner_flags=False, allow_baseline_flags=True).fix
    # guardrails:selftest-full-start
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

        # Manifest glob counters + --fix (respecting code fences & inline backticks)
        (repo / "src" / "nested").mkdir(parents=True)
        (repo / ".venv" / "pkg").mkdir(parents=True)
        (repo / "src" / "nested" / "extra.py").write_text("Y = 2\n", encoding="utf-8")
        (repo / "src" / "a1.txt").write_text("z\n", encoding="utf-8")
        (repo / ".venv" / "pkg" / "ign.py").write_text("IG = 0\n", encoding="utf-8")
        (repo / ".guardrails").mkdir(parents=True)
        (repo / ".guardrails" / "manifest.json").write_text(
            json.dumps({"counters": {"modules": "src/**/*.py", "txt_one": "src/a?.txt"}}),
            encoding="utf-8",
        )
        counts = resolve_manifest_counters(repo)
        if counts.get("modules") != 2 or counts.get("txt_one") != 1:
            raise AssertionError(f"Unexpected manifest counter counts: {counts}")
        idx.write_text(
            "# Index\n[Sample](../../src/sample.py)\n"
            "<!-- GUARDRAIL: modules=99 --> `<!-- GUARDRAIL: modules=88 -->`\n"
            "```md\n<!-- GUARDRAIL: modules=77 -->\n```\n"
            "<!-- GUARDRAIL: txt_one=0 -->\n",
            encoding="utf-8",
        )
        fixed_count = fix_index_counters(repo, idx, counts)
        if fixed_count != 2:
            raise AssertionError(f"Expected 2 fixed counters, got {fixed_count}")
        fixed_text = idx.read_text(encoding="utf-8")
        if "`<!-- GUARDRAIL: modules=88 -->`" not in fixed_text or "<!-- GUARDRAIL: modules=77 -->" not in fixed_text:
            raise AssertionError("fix_index_counters mutated inline backtick or fenced block")
        if verify_index_markdown(repo, idx, counts)[0]:
            raise AssertionError("Expected 0 violations after fix_index_counters")
    except Exception as exc:  # noqa: BLE001
        print(f"[FAIL] {UNIT_NAME}-self-test — {exc}", file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    # guardrails:selftest-full-end
    print(f"[PASS] {UNIT_NAME} self-test OK")
    return 0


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

    counters = resolve_manifest_counters(security_root)
    violations, checked = verify_index_markdown(security_root, index_file, counters)
    if opts.fix:
        updated = fix_index_counters(security_root, index_file, counters)
        if updated > 0:
            print(f"[FIXED] Updated {updated} counter(s)")
            violations, checked = verify_index_markdown(security_root, index_file, counters)
    for v in violations:
        if v.rule_id == "index-counter-drift":
            v = Violation(
                v.rule_id, v.rel_path, v.line, v.anchor, v.message,
                f"{v.fix}; Run: python scripts/guardrails/check_runner.py --fix",
            )
        print(v.format())
    if violations:
        return 1
    print(f"[PASS] {UNIT_NAME} ({checked} items checked)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

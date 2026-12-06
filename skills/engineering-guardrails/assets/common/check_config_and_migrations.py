#!/usr/bin/env python3
"""Zero-dependency config secret & migration integrity guardrail (`scripts/guardrails/checks/check_config_and_migrations.py`).

Works both via `check_runner.py` and directly (`python checks/check_config_and_migrations.py`).
"""

import ast
import hashlib
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tokenize
from pathlib import Path
from typing import Dict, List, Optional, Pattern, Sequence, Set, Tuple

GUARDRAILS_DIR = Path(__file__).resolve().parent.parent
if str(GUARDRAILS_DIR) not in sys.path:
    sys.path.insert(0, str(GUARDRAILS_DIR))

from check_runner import (  # noqa: E402
    BaselineRatchet,
    DEFAULT_IGNORED_DIRS,
    Violation,
    find_git_root,
    is_within_root,
    normalize_path,
    parse_cli_args,
)

UNIT_NAME = "check_config_and_migrations"
MAX_ENV_DISCOVERY_DEPTH = 3
CONFIG_EXTS = {".yml", ".yaml", ".toml", ".ini", ".cfg"}
CONFIG_DIR_NAMES = {"config", "settings", "configs"}
TEST_DIR_NAMES = {"tests", "test"}

EXAMPLE_SUFFIX_RE = re.compile(r"\.(?:example|sample|template)$", re.IGNORECASE)
CONFIG_EXAMPLE_RE = re.compile(r"\.(?:example|sample|template)(?:\.[a-z0-9]+)?$", re.IGNORECASE)

ENV_DECL_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")
SENSITIVE_KEY_RE = re.compile(
    r"^[a-z0-9_.-]*(?:password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key"
    r"|secret[-_]?key|signing[-_]?key|encrypt(?:ion)?[-_]?key|master[-_]?key)$",
    re.IGNORECASE,
)
NON_SECRET_PREFIX_RE = re.compile(
    r"^(?:enable|disable|allow|require|use|has|is|max|min|expire|ttl|timeout|header|cookie|param|query"
    r"|field|column|claim|prefix|suffix|type|alg|algorithm|format|mode|strategy|encoder|provider"
    r"|issuer|subject|audience|name|path|file|location|url|uri|endpoint)[-_]",
    re.IGNORECASE,
)
NON_SECRET_SUFFIX_RE = re.compile(
    r"[-_](?:header|cookie|param|query|prefix|suffix|ttl|timeout|expire|expiration|seconds|millis|ms"
    r"|minutes|hours|days|type|alg|algorithm|format|mode|strategy|encoder|provider|issuer|subject"
    r"|audience|name|path|file|location|uri|url|endpoint|enabled|disabled|required|length|size|count)$",
    re.IGNORECASE,
)
URL_CRED_RE = re.compile(r"://[^/\s:@\"']*:([^/\s@\"']+)@")
NUMBER_OR_DURATION_RE = re.compile(r"^\d+(?:\.\d+)?[smhd]?$", re.IGNORECASE)
PLACEHOLDER_WORD_RE = re.compile(r"^(?:changeme|change_me|your_.*|placeholder|example)$", re.IGNORECASE)
INI_INTERP_RE = re.compile(r"^%\([^)]+\)[sdfr]$")

DJANGO_MIG_RE = re.compile(r"^(\d{4})_.+\.py$")
ALEMBIC_DESTRUCTIVE_RE = re.compile(r"(?:\bop\.drop_table\b|\bdrop\s+table\b|\btruncate\b)", re.IGNORECASE)
DJANGO_DESTRUCTIVE_RE = re.compile(r"(?:\bmigrations\.DeleteModel\b|\bdrop\s+table\b|\btruncate\b)", re.IGNORECASE)
ALLOW_DESTRUCTIVE_RE = re.compile(r"#\s*guardrail-allow:\s*destructive-ddl\b")


def is_git_ignored_untracked(security_root: Path, rel_path: str) -> bool:
    """Return True only when .git exists and rel_path is both untracked and gitignored."""
    if not (security_root / ".git").exists():
        return False
    git_rel = normalize_path(rel_path)
    try:
        ls = subprocess.run(
            ["git", "-C", str(security_root), "ls-files", "--error-unmatch", "--", git_rel],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if ls.returncode == 0:
            return False
        ci = subprocess.run(
            ["git", "-C", str(security_root), "check-ignore", "-q", "--", git_rel],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return ci.returncode == 0
    except OSError:
        return False


def _is_safe_file(path: Path, real_root: Path) -> bool:
    try:
        return not path.is_symlink() and path.is_file() and is_within_root(path.resolve(), real_root)
    except OSError:
        return False


def _is_safe_dir(path: Path, real_root: Path) -> bool:
    try:
        return not path.is_symlink() and path.is_dir() and is_within_root(path.resolve(), real_root)
    except OSError:
        return False


def _strip_quotes(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        return s[1:-1].strip()
    return s


def _strip_inline_comment(raw: str, comment_chars: str = "#") -> str:
    quote = ""
    i = 0
    while i < len(raw):
        ch = raw[i]
        if ch == "\\" and quote == '"':
            i += 2
            continue
        if quote:
            if ch == quote:
                quote = ""
        elif ch in ('"', "'"):
            quote = ch
        elif ch in comment_chars and (i == 0 or raw[i - 1].isspace()):
            return raw[:i].rstrip()
        i += 1
    return raw.strip()


def _find_unquoted_sep(text: str, seps: str) -> int:
    quote = ""
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "\\" and quote == '"':
            i += 2
            continue
        if quote:
            if ch == quote:
                quote = ""
        elif ch in ('"', "'"):
            quote = ch
        elif ch in seps:
            if ch == ":" and i + 1 < len(text) and not text[i + 1].isspace():
                # In YAML, `key: value` or `key:` requires whitespace or end-of-line after ':'
                if seps == ":":
                    i += 1
                    continue
            return i
        i += 1
    return -1


def is_plaintext_secret_value(raw_val: str) -> bool:
    """Return True if raw_val looks like a hardcoded credential rather than a placeholder or metadata."""
    s = _strip_quotes(raw_val)
    if not s or s.lower() in {"null", "~", "true", "false", "none"}:
        return False
    if NUMBER_OR_DURATION_RE.match(s) or PLACEHOLDER_WORD_RE.match(s) or INI_INTERP_RE.match(s):
        return False
    if (s.startswith("<") and s.endswith(">")) or (s.startswith("ENC(") and s.endswith(")")) or s.startswith("{cipher}"):
        return False
    if "${" not in s:
        return True

    literal_parts: List[str] = []
    idx = 0
    while idx < len(s):
        start = s.find("${", idx)
        if start == -1:
            literal_parts.append(s[idx:])
            break
        literal_parts.append(s[idx:start])
        depth = 1
        pos = start + 2
        colon_idx = -1
        while pos < len(s) and depth > 0:
            ch = s[pos]
            if ch == "$" and pos + 1 < len(s) and s[pos + 1] == "{":
                depth += 1
                pos += 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    break
            elif ch == ":" and depth == 1 and colon_idx == -1:
                colon_idx = pos
            pos += 1
        if depth != 0:
            return True
        if colon_idx != -1:
            fallback = _strip_quotes(s[colon_idx + 1 : pos])
            if is_plaintext_secret_value(fallback):
                return True
        idx = pos + 1

    cleaned = re.sub(r"\b(?:Bearer|Basic|Token)\b", "", "".join(literal_parts), flags=re.IGNORECASE)
    cleaned = re.sub(r"[\s:_./,-]+", "", cleaned)
    return bool(cleaned)


def _is_non_secret_key(leaf: str) -> bool:
    return bool(NON_SECRET_PREFIX_RE.search(leaf) or NON_SECRET_SUFFIX_RE.search(leaf))


def _scan_url_creds(rel: str, ln: int, full_key: str, val: str, violations: List[Violation]) -> None:
    for m in URL_CRED_RE.finditer(val):
        if is_plaintext_secret_value(m.group(1)):
            violations.append(
                Violation(
                    "config-url-credential",
                    rel,
                    ln,
                    f"url-cred:{full_key}",
                    f"Embedded credentials in URL for '{full_key}'",
                    f"Replace inline URL password in '{full_key}' with a placeholder or env var",
                )
            )
            return


def _split_flow_entries(body: str) -> List[str]:
    entries: List[str] = []
    quote = ""
    depth = 0
    start = 0
    i = 0
    while i < len(body):
        ch = body[i]
        if ch == "\\" and quote == '"':
            i += 2
            continue
        if quote:
            if ch == quote:
                quote = ""
        elif ch in ('"', "'"):
            quote = ch
        elif ch in "{[":
            depth += 1
        elif ch in "}]":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            entries.append(body[start:i].strip())
            start = i + 1
        i += 1
    tail = body[start:].strip()
    if tail:
        entries.append(tail)
    return entries


def _check_config_entry(
    rel: str,
    ln: int,
    full_key: str,
    parent_key: str,
    val: str,
    violations: List[Violation],
    flow_sep: str = ":",
) -> None:
    stripped = val.strip()
    if stripped.startswith("{") and stripped.endswith("}") and not stripped.startswith("{cipher}"):
        inner = stripped[1:-1].strip()
        if inner:
            for item in _split_flow_entries(inner):
                sep = _find_unquoted_sep(item, flow_sep)
                if sep > 0:
                    sub_key = _strip_quotes(item[:sep].strip())
                    sub_val = _strip_quotes(item[sep + 1 :].strip())
                    leaf_parent = full_key.rsplit(".", 1)[-1]
                    _check_config_entry(
                        rel, ln, f"{full_key}.{sub_key}", leaf_parent, sub_val, violations, flow_sep
                    )
            return

    leaf = full_key.rsplit(".", 1)[-1]
    if not _is_non_secret_key(leaf):
        leaf_sens = bool(SENSITIVE_KEY_RE.match(leaf))
        wrapped_sens = leaf.lower() in {"value", "raw", "text"} and bool(
            parent_key and not _is_non_secret_key(parent_key) and SENSITIVE_KEY_RE.match(parent_key)
        )
        if (leaf_sens or wrapped_sens) and is_plaintext_secret_value(stripped):
            violations.append(
                Violation(
                    "config-plaintext-secret",
                    rel,
                    ln,
                    f"config-secret:{full_key}",
                    f"Hardcoded value for sensitive key '{full_key}'",
                    f"Remove plaintext value for '{full_key}' and inject via runtime environment",
                )
            )
            return
    _scan_url_creds(rel, ln, full_key, stripped, violations)


def _scan_env_file(file_path: Path, rel: str, violations: List[Violation]) -> None:
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    for ln, line in enumerate(lines, start=1):
        m = ENV_DECL_RE.match(line)
        if not m:
            _scan_url_creds(rel, ln, "<env>", _strip_inline_comment(line), violations)
            continue
        key = m.group(1)
        val = _strip_inline_comment(m.group(2))
        _check_config_entry(rel, ln, key, "", val, violations)


def _scan_yaml_file(file_path: Path, rel: str, violations: List[Violation]) -> None:
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    stack: List[Tuple[int, str]] = []
    for ln, raw in enumerate(lines, start=1):
        trimmed = raw.strip()
        if not trimmed or trimmed.startswith("#") or trimmed.startswith("---"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        work = raw[indent:]
        if work.startswith("- ") or work == "-":
            indent += 2 if len(work) > 1 else 1
            work = work[2:].lstrip() if len(work) > 1 else ""
            while indent < len(raw) and raw[indent] == " ":
                indent += 1
        while stack and stack[-1][0] >= indent:
            stack.pop()
        sep = _find_unquoted_sep(work, ":")
        if sep <= 0:
            parent = ".".join(k for _, k in stack) if stack else "<item>"
            _scan_url_creds(rel, ln, parent, _strip_inline_comment(work), violations)
            continue
        key = _strip_quotes(work[:sep].strip())
        parent_key = stack[-1][1] if stack else ""
        full_key = ".".join([*(k for _, k in stack), key]) if stack else key
        val_raw = _strip_inline_comment(work[sep + 1 :]).strip()
        if not val_raw or val_raw in {"|", ">", "|-", ">-"}:
            stack.append((indent, key))
            continue
        val = _strip_quotes(val_raw)
        _check_config_entry(rel, ln, full_key, parent_key, val, violations, flow_sep=":")


def _scan_toml_file(file_path: Path, rel: str, violations: List[Violation]) -> None:
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    section = ""
    multiline_delim = ""
    for ln, raw in enumerate(lines, start=1):
        if multiline_delim:
            if multiline_delim in raw:
                multiline_delim = ""
            continue
        cleaned = _strip_inline_comment(raw).strip()
        if not cleaned:
            continue
        if cleaned.startswith("[[") and cleaned.endswith("]]"):
            section = cleaned[2:-2].strip()
            continue
        if cleaned.startswith("[") and cleaned.endswith("]"):
            section = cleaned[1:-1].strip()
            continue
        sep = _find_unquoted_sep(cleaned, "=")
        if sep <= 0:
            _scan_url_creds(rel, ln, section or "<toml>", cleaned, violations)
            continue
        key = _strip_quotes(cleaned[:sep].strip())
        val_raw = cleaned[sep + 1 :].strip()
        for delim in ('"""', "'''"):
            if val_raw.startswith(delim) and val_raw.count(delim) == 1:
                multiline_delim = delim
                break
        if multiline_delim:
            continue
        full_key = f"{section}.{key}" if section else key
        parent_key = section.rsplit(".", 1)[-1] if section else ""
        _check_config_entry(rel, ln, full_key, parent_key, _strip_quotes(val_raw), violations, flow_sep="=")


def _scan_ini_file(file_path: Path, rel: str, violations: List[Violation]) -> None:
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    section = ""
    for ln, raw in enumerate(lines, start=1):
        trimmed = raw.strip()
        if not trimmed or trimmed[0] in ("#", ";"):
            continue
        cleaned = _strip_inline_comment(trimmed, comment_chars="#;").strip()
        if not cleaned:
            continue
        if cleaned.startswith("[") and cleaned.endswith("]"):
            section = cleaned[1:-1].strip()
            continue
        sep = _find_unquoted_sep(cleaned, "=:")
        if sep <= 0:
            _scan_url_creds(rel, ln, section or "<ini>", cleaned, violations)
            continue
        key = _strip_quotes(cleaned[:sep].strip())
        val = _strip_quotes(cleaned[sep + 1 :].strip())
        full_key = f"{section}.{key}" if section else key
        parent_key = section.rsplit(".", 1)[-1] if section else ""
        _check_config_entry(rel, ln, full_key, parent_key, val, violations)


def _discover_env_and_config_files(
    project_root: Path,
    security_root: Path,
    real_root: Path,
) -> Tuple[List[Path], List[Path]]:
    env_files: List[Path] = []
    config_files: List[Path] = []
    seen_real: Set[Path] = set()

    def walk_env(cur: Path, depth: int) -> None:
        if not _is_safe_dir(cur, real_root):
            return
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            if entry.is_symlink():
                continue
            if entry.is_file() and entry.name.startswith(".env") and not EXAMPLE_SUFFIX_RE.search(entry.name):
                if _is_safe_file(entry, real_root):
                    rel = normalize_path(os.path.relpath(str(entry), str(security_root)))
                    if not is_git_ignored_untracked(security_root, rel):
                        real_f = entry.resolve()
                        if real_f not in seen_real:
                            seen_real.add(real_f)
                            env_files.append(entry)
            elif entry.is_dir() and depth < MAX_ENV_DISCOVERY_DEPTH and entry.name not in DEFAULT_IGNORED_DIRS:
                walk_env(entry, depth + 1)

    def walk_config_tree(cur: Path) -> None:
        if not _is_safe_dir(cur, real_root):
            return
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            if entry.is_symlink():
                continue
            if entry.is_dir():
                if entry.name not in DEFAULT_IGNORED_DIRS and entry.name not in TEST_DIR_NAMES:
                    walk_config_tree(entry)
            elif (
                entry.is_file()
                and entry.suffix.lower() in CONFIG_EXTS
                and not CONFIG_EXAMPLE_RE.search(entry.name)
                and _is_safe_file(entry, real_root)
            ):
                real_f = entry.resolve()
                if real_f not in seen_real:
                    seen_real.add(real_f)
                    config_files.append(entry)

    def discover_config_roots(cur: Path, depth: int) -> None:
        if not _is_safe_dir(cur, real_root):
            return
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            if entry.is_symlink():
                continue
            if depth == 0 and entry.is_file():
                if (
                    entry.suffix.lower() in CONFIG_EXTS
                    and not CONFIG_EXAMPLE_RE.search(entry.name)
                    and _is_safe_file(entry, real_root)
                ):
                    real_f = entry.resolve()
                    if real_f not in seen_real:
                        seen_real.add(real_f)
                        config_files.append(entry)
            elif entry.is_dir():
                if entry.name in DEFAULT_IGNORED_DIRS or entry.name in TEST_DIR_NAMES:
                    continue
                if entry.name in CONFIG_DIR_NAMES:
                    walk_config_tree(entry)
                else:
                    discover_config_roots(entry, depth + 1)

    walk_env(project_root, 0)
    discover_config_roots(project_root, 0)
    return sorted(env_files), sorted(config_files)


def _sha256_lf_normalized(file_path: Path) -> str:
    data = file_path.read_bytes().replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    return hashlib.sha256(data).hexdigest()


def _load_migration_manifest(manifest_path: Path) -> Dict[str, str]:
    manifest: Dict[str, str] = {}
    if not manifest_path.is_file():
        return manifest
    for raw in manifest_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        manifest[normalize_path(k.strip())] = v.strip().lower()
    return manifest


def _strip_python_comments_lines(raw_text: str) -> List[Tuple[int, str]]:
    comment_col: Dict[int, int] = {}
    try:
        for tok in tokenize.generate_tokens(io.StringIO(raw_text).readline):
            if tok.type == tokenize.COMMENT and tok.start[0] not in comment_col:
                comment_col[tok.start[0]] = tok.start[1]
    except tokenize.TokenError:
        pass
    out: List[Tuple[int, str]] = []
    for ln, line in enumerate(raw_text.splitlines(), start=1):
        col = comment_col.get(ln)
        out.append((ln, line[:col] if col is not None else line))
    return out


def _extract_str_or_seq(node: ast.AST) -> List[str]:
    if isinstance(node, ast.Constant):
        if node.value is None:
            return []
        if isinstance(node.value, str):
            return [node.value]
    if isinstance(node, (ast.Tuple, ast.List)):
        res: List[str] = []
        for elt in node.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                res.append(elt.value)
        return res
    return []


def _parse_alembic_revisions(raw_text: str) -> Tuple[Optional[str], List[str]]:
    rev: Optional[str] = None
    down_revs: List[str] = []
    try:
        tree = ast.parse(raw_text)
        for node in tree.body:
            target_id: Optional[str] = None
            val_node: Optional[ast.AST] = None
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                target_id = node.targets[0].id
                val_node = node.value
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
                target_id = node.target.id
                val_node = node.value
            if target_id == "revision" and val_node is not None:
                strs = _extract_str_or_seq(val_node)
                if strs:
                    rev = strs[0]
            elif target_id == "down_revision" and val_node is not None:
                down_revs = _extract_str_or_seq(val_node)
        return rev, down_revs
    except SyntaxError:
        rm = re.search(r"^\s*revision\s*(?::[^=]+)?=\s*['\"]([^'\"]+)['\"]", raw_text, re.MULTILINE)
        rev = rm.group(1) if rm else None
        dm = re.search(r"^\s*down_revision\s*(?::[^=]+)?=\s*(.+)$", raw_text, re.MULTILINE)
        if dm:
            down_revs = re.findall(r"['\"]([^'\"]+)['\"]", dm.group(1))
        return rev, down_revs


def _discover_migration_dirs(project_root: Path, real_root: Path) -> Tuple[List[Path], List[Path]]:
    alembic_dirs: List[Path] = []
    django_dirs: List[Path] = []

    def walk(cur: Path) -> None:
        if not _is_safe_dir(cur, real_root):
            return
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            if entry.is_symlink() or not entry.is_dir():
                continue
            if entry.name in DEFAULT_IGNORED_DIRS:
                continue
            if entry.name == "versions" and cur.name in {"alembic", "migrations"}:
                alembic_dirs.append(entry)
                continue
            if entry.name == "migrations":
                django_dirs.append(entry)
            walk(entry)

    walk(project_root)
    return sorted(alembic_dirs), sorted(django_dirs)


def _check_archived_or_destructive(
    mig_file: Path,
    project_root: Path,
    security_root: Path,
    manifest: Dict[str, str],
    matched_manifest_keys: Set[str],
    destructive_re: Pattern[str],
    destructive_rule_id: str,
    destructive_anchor_prefix: str,
    destructive_label: str,
    violations: List[Violation],
) -> str:
    rel_proj = normalize_path(os.path.relpath(str(mig_file), str(project_root)))
    rel_sec = normalize_path(os.path.relpath(str(mig_file), str(security_root)))
    manifest_key = rel_sec if rel_sec in manifest else (rel_proj if rel_proj in manifest else None)
    if manifest_key is not None:
        matched_manifest_keys.add(manifest_key)
        if _sha256_lf_normalized(mig_file) != manifest[manifest_key]:
            violations.append(
                Violation(
                    "migration-checksum-mismatch",
                    manifest_key,
                    1,
                    f"mig-modified:{manifest_key}",
                    f"Archived migration modified: {manifest_key}",
                    "Create a new migration instead of editing archived migrations",
                )
            )
        return rel_sec

    raw_text = mig_file.read_text(encoding="utf-8", errors="replace")
    if not ALLOW_DESTRUCTIVE_RE.search(raw_text):
        for ln, code_line in _strip_python_comments_lines(raw_text):
            if destructive_re.search(code_line):
                violations.append(
                    Violation(
                        destructive_rule_id,
                        rel_sec,
                        ln,
                        f"{destructive_anchor_prefix}:{rel_sec}",
                        f"Unapproved destructive operation in {destructive_label} '{rel_sec}'",
                        "Add `# guardrail-allow: destructive-ddl` if intentional",
                    )
                )
                break
    return rel_sec


def scan_config_and_migrations(
    project_root: Path,
    security_root: Optional[Path] = None,
    guardrails_dir: Optional[Path] = None,
) -> Tuple[List[Violation], int]:
    """Run Part A (config/.env plaintext secrets) and Part B (Alembic & Django migration integrity)."""
    sec_root = security_root if security_root is not None else project_root
    g_dir = guardrails_dir if guardrails_dir is not None else GUARDRAILS_DIR
    real_root = sec_root.resolve()
    violations: List[Violation] = []
    checked = 0

    env_files, config_files = _discover_env_and_config_files(project_root, sec_root, real_root)
    for env_file in env_files:
        checked += 1
        rel = normalize_path(os.path.relpath(str(env_file), str(sec_root)))
        _scan_env_file(env_file, rel, violations)

    for cfg in config_files:
        checked += 1
        rel = normalize_path(os.path.relpath(str(cfg), str(sec_root)))
        ext = cfg.suffix.lower()
        if ext in {".yml", ".yaml"}:
            _scan_yaml_file(cfg, rel, violations)
        elif ext == ".toml":
            _scan_toml_file(cfg, rel, violations)
        else:
            _scan_ini_file(cfg, rel, violations)

    manifest = _load_migration_manifest(g_dir / "baselines" / "migrations.checksums.txt")
    matched_manifest_keys: Set[str] = set()
    alembic_dirs, django_dirs = _discover_migration_dirs(project_root, real_root)

    for versions_dir in alembic_dirs:
        seen_revs: Dict[str, str] = {}
        all_revs: List[Tuple[str, str]] = []
        referenced_parents: Set[str] = set()
        for mig in sorted(versions_dir.iterdir(), key=lambda p: p.name):
            if mig.name == "__init__.py" or mig.suffix != ".py" or not _is_safe_file(mig, real_root):
                continue
            checked += 1
            rel_proj = _check_archived_or_destructive(
                mig,
                project_root,
                sec_root,
                manifest,
                matched_manifest_keys,
                ALEMBIC_DESTRUCTIVE_RE,
                "alembic-destructive-ddl",
                "alembic-ddl",
                "Alembic migration",
                violations,
            )
            raw_text = mig.read_text(encoding="utf-8", errors="replace")
            rev, down_revs = _parse_alembic_revisions(raw_text)
            for parent in down_revs:
                referenced_parents.add(parent)
            if rev:
                if rev in seen_revs:
                    violations.append(
                        Violation(
                            "alembic-duplicate-revision",
                            rel_proj,
                            1,
                            f"alembic-dup:{rev}",
                            f"Duplicate Alembic revision '{rev}' (conflicts with {seen_revs[rev]})",
                            "Assign a unique revision ID",
                        )
                    )
                else:
                    seen_revs[rev] = rel_proj
                    all_revs.append((rev, rel_proj))

        heads = [(r, rp) for r, rp in all_revs if r not in referenced_parents]
        if len(heads) > 1:
            head_ids = ",".join(sorted(r for r, _ in heads))
            rel_dir = normalize_path(os.path.relpath(str(versions_dir), str(project_root)))
            violations.append(
                Violation(
                    "alembic-multiple-heads",
                    heads[0][1],
                    1,
                    f"alembic-heads:{head_ids}",
                    f"Multiple Alembic heads in {rel_dir}: {head_ids}",
                    "Create a merge revision (`alembic merge heads`)",
                )
            )

    for mig_dir in django_dirs:
        seen_prefixes: Dict[str, str] = {}
        for mig in sorted(mig_dir.iterdir(), key=lambda p: p.name):
            dm = DJANGO_MIG_RE.match(mig.name)
            if not dm or not _is_safe_file(mig, real_root):
                continue
            checked += 1
            prefix = dm.group(1)
            rel_proj = _check_archived_or_destructive(
                mig,
                project_root,
                sec_root,
                manifest,
                matched_manifest_keys,
                DJANGO_DESTRUCTIVE_RE,
                "django-destructive-ddl",
                "django-ddl",
                "Django migration",
                violations,
            )
            if prefix in seen_prefixes:
                violations.append(
                    Violation(
                        "django-duplicate-prefix",
                        rel_proj,
                        1,
                        f"django-dup:{prefix}",
                        f"Duplicate Django migration prefix '{prefix}' (conflicts with {seen_prefixes[prefix]})",
                        "Run `python manage.py makemigrations --merge` or renumber",
                    )
                )
            else:
                seen_prefixes[prefix] = rel_proj

    for archived in sorted(manifest.keys()):
        if archived not in matched_manifest_keys:
            violations.append(
                Violation(
                    "migration-deleted",
                    archived,
                    1,
                    f"mig-deleted:{archived}",
                    f"Archived migration deleted: {archived}",
                    "Restore archived migration or update migrations.checksums.txt",
                )
            )

    return violations, checked


def run_self_test() -> int:
    tmp_dir = Path(tempfile.mkdtemp(prefix="check-config-mig-py-"))
    try:
        # 1. Config & .env plaintext secrets, URL creds, redaction, metadata exclusion, gitignore
        repo = tmp_dir / "repo"
        (repo / "config").mkdir(parents=True)
        (repo / "tests" / "fixtures").mkdir(parents=True)
        g_dir = repo / "scripts" / "guardrails"
        g_dir.mkdir(parents=True)

        subprocess.run(["git", "init"], cwd=str(repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (repo / ".gitignore").write_text(".env.local\n.env\n", encoding="utf-8")
        (repo / ".env.local").write_text("LOCAL_SECRET=ignored_local_99\n", encoding="utf-8")
        (repo / ".env.staging").write_text("JWT_SIGNING_KEY=staging_secret_99\n", encoding="utf-8")
        (repo / ".env").write_text("MASTER_KEY=tracked_secret_99\n", encoding="utf-8")
        subprocess.run(
            ["git", "add", "-f", ".env"],
            cwd=str(repo),
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        # Ignored test fixture must NOT be scanned
        (repo / "tests" / "fixtures" / "secret.yml").write_text("db:\n  password: test_only_val\n", encoding="utf-8")
        # Metadata & placeholders must NOT trigger; URL cred on token_url MUST trigger
        (repo / "config" / "app.yml").write_text(
            "\n".join([
                "auth:",
                "  enable_token: true",
                "  token_ttl: 300",
                "  password_encoder: bcrypt",
                "  secret_key: ${APP_SECRET}",
                "  api_key: changeme",
                '  encryption_key: "ENC(abcdef)"',
                "  private_key: <inject-at-runtime>",
                "  token_url: https://svc:urlSecret99@auth.example.com/tok",
                "  nested: { signing_key: inlineYamlSecret99 }",
            ])
            + "\n",
            encoding="utf-8",
        )
        (repo / "settings.toml").write_text(
            '[database]\npassword = "toml_secret_val"\nport = 5432\n',
            encoding="utf-8",
        )

        # 2. Alembic migrations: archived LF-normalized + multi-head + duplicate rev + unapproved op.drop_table
        alembic_ver = repo / "alembic" / "versions"
        alembic_ver.mkdir(parents=True)
        m1_lf = 'revision = "0001"\ndown_revision = None\n# op.drop_table("safe_comment")\n'
        m1_sha = hashlib.sha256(m1_lf.encode("utf-8")).hexdigest()
        (alembic_ver / "0001_init.py").write_bytes(m1_lf.replace("\n", "\r\n").encode("utf-8"))
        (alembic_ver / "0002_a.py").write_text('revision = "0002"\ndown_revision = "0001"\n', encoding="utf-8")
        (alembic_ver / "0002_b.py").write_text(
            'revision = "0002"\ndown_revision = "0001"\nop.drop_table("users")\n',
            encoding="utf-8",
        )
        (alembic_ver / "0003_branch.py").write_text(
            'revision = "0003"\ndown_revision = "0001"\n',
            encoding="utf-8",
        )

        # 3. Django migrations: duplicate prefix + unapproved DeleteModel
        django_mig = repo / "orders" / "migrations"
        django_mig.mkdir(parents=True)
        (django_mig / "0001_initial.py").write_text("# initial\n", encoding="utf-8")
        (django_mig / "0002_add.py").write_text("# add\n", encoding="utf-8")
        (django_mig / "0002_drop.py").write_text("operations = [migrations.DeleteModel('Order')]\n", encoding="utf-8")

        (g_dir / "baselines").mkdir(parents=True)
        (g_dir / "baselines" / "migrations.checksums.txt").write_text(
            f"alembic/versions/0001_init.py={m1_sha}\n",
            encoding="utf-8",
        )

        violations, _ = scan_config_and_migrations(repo, repo, g_dir)
        rules = [v.rule_id for v in violations]
        anchors = {v.anchor for v in violations}
        formatted = "\n".join(v.format() for v in violations)

        for leaked in ("ignored_local_99", "staging_secret_99", "tracked_secret_99", "urlSecret99", "inlineYamlSecret99", "toml_secret_val"):
            if leaked in formatted:
                raise AssertionError(f"Output leaked secret value: {leaked}")
        if any(".env.local" in v.rel_path for v in violations):
            raise AssertionError("Gitignored untracked .env.local should have been skipped")
        for expected_anchor in (
            "config-secret:<REDACTED>",
            "url-cred:auth.token_url",
            "alembic-dup:0002",
            "alembic-heads:0002,0003",
            "alembic-ddl:alembic/versions/0002_b.py",
            "django-dup:0002",
            "django-ddl:orders/migrations/0002_drop.py",
        ):
            if expected_anchor not in anchors:
                raise AssertionError(f"Missing expected anchor {expected_anchor} in {sorted(anchors)}")
        for expected_key in (
            "JWT_SIGNING_KEY",
            "MASTER_KEY",
            "auth.token_url",
            "auth.nested.signing_key",
            "database.password",
        ):
            if f"'{expected_key}'" not in formatted:
                raise AssertionError(f"Missing expected key '{expected_key}' in violations:\n{formatted}")
        if rules.count("config-plaintext-secret") != 4:
            raise AssertionError(f"Expected 4 config-plaintext-secret violations, got {rules.count('config-plaintext-secret')}")

        # Test BaselineRatchet & prune_resolved
        ratchet = BaselineRatchet(g_dir / "baselines" / "check_config_and_migrations.baseline.txt")
        ratchet.write_baseline(violations)
        if ratchet.evaluate(violations).unbaselined:
            raise AssertionError("Baseline evaluation failed")
        if len(ratchet.evaluate([*violations, violations[0]]).unbaselined) != 1:
            raise AssertionError("Multiset ratchet missed duplicate violation")

        # Merge Alembic heads, remove duplicate, allow destructive DDL, and tamper archived migration
        (alembic_ver / "0002_b.py").write_text(
            '# guardrail-allow: destructive-ddl\nrevision = "0002b"\ndown_revision = "0001"\nop.drop_table("users")\n',
            encoding="utf-8",
        )
        (alembic_ver / "0004_merge.py").write_text(
            'revision = "0004"\ndown_revision = ("0002", "0002b", "0003")\n',
            encoding="utf-8",
        )
        (alembic_ver / "0001_init.py").write_text(m1_lf + "# tampered\n", encoding="utf-8")

        second_violations, _ = scan_config_and_migrations(repo, repo, g_dir)
        second_rules = {v.rule_id for v in second_violations}
        if "migration-checksum-mismatch" not in second_rules:
            raise AssertionError(f"Expected migration-checksum-mismatch, got {second_rules}")
        if "alembic-multiple-heads" in second_rules or "alembic-duplicate-revision" in second_rules:
            raise AssertionError(f"Merge/dedup should have resolved Alembic head & dup: {second_rules}")
        if "alembic-destructive-ddl" in second_rules:
            raise AssertionError("guardrail-allow: destructive-ddl should allow op.drop_table")
        if ratchet.prune_resolved(second_violations) <= 0:
            raise AssertionError("prune_resolved should remove resolved entries")

        # Deleted archived migration check
        (alembic_ver / "0001_init.py").unlink()
        third_rules = {v.rule_id for v in scan_config_and_migrations(repo, repo, g_dir)[0]}
        if "migration-deleted" not in third_rules:
            raise AssertionError("Expected migration-deleted when archived file is removed")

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
    ratchet = BaselineRatchet(GUARDRAILS_DIR / "baselines" / f"{UNIT_NAME}.baseline.txt")
    violations, checked = scan_config_and_migrations(project_root, security_root, GUARDRAILS_DIR)

    if opts.update_baseline:
        ratchet.write_baseline(violations)
        print(f"[PASS] {UNIT_NAME} baseline updated ({len(violations)} entries)")
        return 0
    if opts.prune_resolved:
        ratchet.prune_resolved(violations)

    res = ratchet.evaluate(violations)
    for v in res.unbaselined:
        print(v.format())
    if res.unbaselined:
        return 1
    print(f"[PASS] {UNIT_NAME} ({checked} items checked, {res.baselined_count} baselined)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

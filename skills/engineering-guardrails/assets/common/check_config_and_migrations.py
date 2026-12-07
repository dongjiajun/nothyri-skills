#!/usr/bin/env python3
# @guardrails-version 3.1.0
# @guardrails-managed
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
    read_manifest,
)

UNIT_NAME = "check_config_and_migrations"
MAX_ENV_DISCOVERY_DEPTH = 4
CONFIG_EXTS = {".yml", ".yaml", ".toml", ".ini", ".cfg"}
CONFIG_DIR_NAMES = {"config", "settings", "configs"}
TEST_DIR_NAMES = {"tests", "test", "__tests__"}

EXAMPLE_SUFFIX_RE = re.compile(r"\.(?:example|sample|template)$", re.IGNORECASE)
CONFIG_EXAMPLE_RE = re.compile(r"\.(?:example|sample|template)(?:\.[a-z0-9]+)?$", re.IGNORECASE)

ENV_DECL_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")
SENSITIVE_KEY_RE = re.compile(
    r"^[a-z0-9_.-]*(?:password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key"
    r"|secret[-_]?key|signing[-_]?key|encrypt(?:ion)?[-_]?key|master[-_]?key)$",
    re.IGNORECASE,
)
NON_SECRET_PREFIX_RE = re.compile(
    r"^(?:max|min|expire|ttl|timeout|header|param|query|field|claim|prefix|suffix|type|alg|algorithm"
    r"|format|mode|strategy|encoder|issuer|subject|audience|name|path|file|location|url|uri|endpoint)[-_]",
    re.IGNORECASE,
)
NON_SECRET_BOOL_PREFIX_RE = re.compile(
    r"(?:^|[-_])(?:allow|enable|disable|require|use|has|is)[-_]",
    re.IGNORECASE,
)
NON_SECRET_SUFFIX_RE = re.compile(
    r"[-_](?:header|param|query|prefix|suffix|ttl|timeout|expire|expiration|seconds|millis|ms"
    r"|minutes|hours|days|type|alg|algorithm|format|mode|strategy|encoder|issuer|subject"
    r"|audience|provider|name|path|file|location|url|uri|endpoint|enabled|disabled|required|length|size|count)$",
    re.IGNORECASE,
)
URL_CRED_RE = re.compile(r"://[^/\s:@\"']*:([^/\s@\"']+)@")
PLACEHOLDER_WORD_RE = re.compile(r"^(?:changeme|change_me|your_.*|placeholder|example)$", re.IGNORECASE)
SAFE_SECRET_WRAPPER_RE = re.compile(
    r"^(?:ENC|DEC|CIPHER|ENCRYPT(?:ED)?|SM4|AES|RSA|KMS|VAULT)\s*=?\s*"
    r"(?:\([^)\r\n]*\)|\[[^\]\r\n]*\]|\{[^}\r\n]*\})$",
    re.IGNORECASE,
)
SAFE_SECRET_SCHEME_RE = re.compile(
    r"^(?:(?:kms|vault|sm|secretsmanager|aws-sm|gcp-sm|azure-kv|nacos|apollo)://"
    r"|ref\+[a-z0-9_-]+://|arn:aws:(?:secretsmanager|kms|ssm):)\S+$",
    re.IGNORECASE,
)
INI_INTERP_RE = re.compile(r"^%\([^)]+\)[sdfr]$")
BLOCK_SCALAR_RE = re.compile(r"^[|>](?:[+-]\d*|\d+[+-]?)?$")

DJANGO_MIG_RE = re.compile(r"^(\d{4})_.+\.py$")
DJANGO_SQUASHED_RE = re.compile(r"^\d{4}_squashed_\d{4}_")
SQL_DESTRUCTIVE_RE = re.compile(r"(?:\bdrop\s+table\b|\btruncate\b)", re.IGNORECASE)
SQL_EXEC_CALL_NAMES = {"execute", "exec_driver_sql", "executemany", "executescript", "RunSQL", "text"}
ALLOW_DESTRUCTIVE_RE = re.compile(r"#\s*guardrail-allow:\s*destructive-ddl\b")


def filter_git_ignored_untracked(security_root: Path, rel_paths: Sequence[str]) -> Set[str]:
    """Return subset of rel_paths that are both untracked and gitignored, using at most 2 git calls."""
    if not rel_paths or not (security_root / ".git").exists():
        return set()
    git_rels = sorted({normalize_path(p) for p in rel_paths})
    try:
        ls = subprocess.run(
            ["git", "-C", str(security_root), "ls-files", "-z", "--", *git_rels],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        if ls.returncode != 0:
            return set()
        tracked = {
            normalize_path(p)
            for p in ls.stdout.decode("utf-8", errors="replace").split("\0")
            if p
        }
        untracked = [p for p in git_rels if p not in tracked]
        if not untracked:
            return set()
        ci = subprocess.run(
            ["git", "-C", str(security_root), "check-ignore", "--stdin", "-z"],
            input=("\0".join(untracked) + "\0").encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        if ci.returncode != 0:
            return set()
        return {
            normalize_path(p)
            for p in ci.stdout.decode("utf-8", errors="replace").split("\0")
            if p
        }
    except (OSError, subprocess.SubprocessError):
        return set()


def is_git_ignored_untracked(security_root: Path, rel_path: str) -> bool:
    """Return True only when .git exists and rel_path is both untracked and gitignored."""
    norm = normalize_path(rel_path)
    return norm in filter_git_ignored_untracked(security_root, [norm])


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
                # Require whitespace or end-of-line after ':' so URLs like https://... do not split
                if seps == ":" or text[i : i + 3] == "://":
                    i += 1
                    continue
            return i
        i += 1
    return -1


def load_secret_safe_patterns(security_root: Path) -> List[Pattern[str]]:
    """Compile regex patterns from `.guardrails/manifest.json#secretSafePatterns`, failing closed on bad regex."""
    raw = read_manifest(security_root).get("secretSafePatterns")
    if not isinstance(raw, list):
        return []
    compiled: List[Pattern[str]] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            pat = item.strip()
            try:
                compiled.append(re.compile(pat))
            except re.error as exc:
                raise ValueError(f"Invalid regex in .guardrails/manifest.json secretSafePatterns: {pat} ({exc})") from exc
    return compiled


def is_plaintext_secret_value(raw_val: str, safe_patterns: Sequence[Pattern[str]] = ()) -> bool:
    """Return True if raw_val looks like a hardcoded credential rather than a placeholder or metadata."""
    s = _strip_quotes(raw_val)
    if not s or s.lower() in {"null", "~", "true", "false", "none", "yes", "no"}:
        return False
    if PLACEHOLDER_WORD_RE.match(s) or INI_INTERP_RE.match(s):
        return False
    if (
        (s.startswith("<") and s.endswith(">"))
        or s.startswith("{cipher}")
        or SAFE_SECRET_WRAPPER_RE.match(s)
        or SAFE_SECRET_SCHEME_RE.match(s)
        or any(p.search(s) for p in safe_patterns)
    ):
        return False
    if re.match(r"^!env(?:\s+|$)", s, re.IGNORECASE):
        return False
    if "{{" in s and "}}" in s:
        stripped_tpl = re.sub(r"\{\{[\s\S]*?\}\}", "", s)
        cleaned_tpl = re.sub(r"\b(?:Bearer|Basic|Token)\b", "", stripped_tpl, flags=re.IGNORECASE)
        cleaned_tpl = re.sub(r"[\s:_./,-]+", "", cleaned_tpl)
        if not cleaned_tpl:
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
            after_colon = s[colon_idx + 1 : pos]
            if not after_colon.startswith("?"):
                if after_colon[:1] in ("-", "+", "="):
                    after_colon = after_colon[1:]
                fallback = _strip_quotes(after_colon)
                if is_plaintext_secret_value(fallback, safe_patterns):
                    return True
        else:
            inner = s[start + 2 : pos]
            dm = re.match(r"^[A-Za-z_][A-Za-z0-9_]*([-+=?])([\s\S]*)$", inner)
            if dm and dm.group(1) != "?":
                fallback = _strip_quotes(dm.group(2))
                if is_plaintext_secret_value(fallback, safe_patterns):
                    return True
        idx = pos + 1

    cleaned = re.sub(r"\b(?:Bearer|Basic|Token)\b", "", "".join(literal_parts), flags=re.IGNORECASE)
    cleaned = re.sub(r"[\s:_./,-]+", "", cleaned)
    return bool(cleaned)


_is_plaintext_secret_value = is_plaintext_secret_value


def _is_non_secret_key(leaf: str) -> bool:
    return bool(
        NON_SECRET_PREFIX_RE.search(leaf)
        or NON_SECRET_BOOL_PREFIX_RE.search(leaf)
        or NON_SECRET_SUFFIX_RE.search(leaf)
    )


def _scan_url_creds(
    rel: str,
    ln: int,
    full_key: str,
    val: str,
    violations: List[Violation],
    safe_patterns: Sequence[Pattern[str]] = (),
) -> None:
    for m in URL_CRED_RE.finditer(val):
        if is_plaintext_secret_value(m.group(1), safe_patterns):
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
    safe_patterns: Sequence[Pattern[str]] = (),
) -> None:
    stripped = val.strip()
    if (
        stripped.startswith("{")
        and stripped.endswith("}")
        and not stripped.startswith("{cipher}")
        and not (stripped.startswith("{{") and stripped.endswith("}}"))
    ):
        inner = stripped[1:-1].strip()
        if inner:
            for item in _split_flow_entries(inner):
                sep = _find_unquoted_sep(item, flow_sep)
                if sep > 0:
                    sub_key = _strip_quotes(item[:sep].strip())
                    sub_val = _strip_quotes(item[sep + 1 :].strip())
                    leaf_parent = full_key.rsplit(".", 1)[-1]
                    _check_config_entry(
                        rel, ln, f"{full_key}.{sub_key}", leaf_parent, sub_val, violations, flow_sep, safe_patterns
                    )
            return

    leaf = full_key.rsplit(".", 1)[-1]
    if not _is_non_secret_key(leaf):
        leaf_sens = bool(SENSITIVE_KEY_RE.match(leaf))
        wrapped_sens = leaf.lower() in {"value", "raw", "text"} and bool(
            parent_key and not _is_non_secret_key(parent_key) and SENSITIVE_KEY_RE.match(parent_key)
        )
        if (leaf_sens or wrapped_sens) and is_plaintext_secret_value(stripped, safe_patterns):
            violations.append(
                Violation(
                    "config-plaintext-secret",
                    rel,
                    ln,
                    f"config-key:{full_key}",
                    f"Hardcoded value for sensitive key '{full_key}'",
                    f"Remove plaintext value for '{full_key}' and inject via runtime environment",
                )
            )
            return
    _scan_url_creds(rel, ln, full_key, stripped, violations, safe_patterns)


def _scan_env_file(
    file_path: Path,
    rel: str,
    violations: List[Violation],
    safe_patterns: Sequence[Pattern[str]] = (),
) -> None:
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    for ln, line in enumerate(lines, start=1):
        m = ENV_DECL_RE.match(line)
        if not m:
            _scan_url_creds(rel, ln, "<env>", _strip_inline_comment(line), violations, safe_patterns)
            continue
        key = m.group(1)
        val = _strip_inline_comment(m.group(2))
        _check_config_entry(rel, ln, key, "", val, violations, safe_patterns=safe_patterns)


def _scan_yaml_file(
    file_path: Path,
    rel: str,
    violations: List[Violation],
    safe_patterns: Sequence[Pattern[str]] = (),
) -> None:
    lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    stack: List[Tuple[int, str]] = []
    in_block_scalar = False
    block_base_indent = 0
    for ln, raw in enumerate(lines, start=1):
        if in_block_scalar:
            if not raw.strip():
                continue
            raw_indent = len(raw) - len(raw.lstrip(" "))
            if raw_indent > block_base_indent:
                continue
            in_block_scalar = False

        trimmed = raw.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        if trimmed == "---" or trimmed.startswith("--- "):
            stack.clear()
            continue

        line_indent = len(raw) - len(raw.lstrip(" "))
        indent = line_indent
        work = raw[indent:]
        is_list_item = False
        if work.startswith("- ") or work == "-":
            is_list_item = True
            indent += 2 if len(work) > 1 else 1
            work = work[2:].lstrip() if len(work) > 1 else ""
            while indent < len(raw) and raw[indent] == " ":
                indent += 1
        while stack and stack[-1][0] >= indent:
            stack.pop()
        if not work or work.startswith("#"):
            continue

        sep = _find_unquoted_sep(work, ":")
        if sep <= 0:
            parent = ".".join(k for _, k in stack) if stack else "<item>"
            parent_key = stack[-1][1] if stack else ""
            item_cleaned = _strip_inline_comment(work).strip()
            if is_list_item:
                item_unquoted = _strip_quotes(item_cleaned)
                em = ENV_DECL_RE.match(item_unquoted)
                if em:
                    env_key = em.group(1)
                    env_val = _strip_inline_comment(em.group(2))
                    full_key = ".".join([*(k for _, k in stack), env_key]) if stack else env_key
                    _check_config_entry(
                        rel, ln, full_key, parent_key, _strip_quotes(env_val), violations, flow_sep=":", safe_patterns=safe_patterns
                    )
                    continue
                if item_unquoted.startswith("{") and item_unquoted.endswith("}"):
                    _check_config_entry(
                        rel, ln, parent, parent_key, item_unquoted, violations, flow_sep=":", safe_patterns=safe_patterns
                    )
                    continue
            _scan_url_creds(rel, ln, parent, item_cleaned, violations, safe_patterns)
            continue

        key = _strip_quotes(work[:sep].strip())
        parent_key = stack[-1][1] if stack else ""
        full_key = ".".join([*(k for _, k in stack), key]) if stack else key
        val_raw = _strip_inline_comment(work[sep + 1 :]).strip()
        if BLOCK_SCALAR_RE.match(val_raw):
            in_block_scalar = True
            block_base_indent = line_indent
            continue
        if not val_raw:
            stack.append((indent, key))
            continue
        val = _strip_quotes(val_raw)
        _check_config_entry(rel, ln, full_key, parent_key, val, violations, flow_sep=":", safe_patterns=safe_patterns)


def _scan_toml_file(
    file_path: Path,
    rel: str,
    violations: List[Violation],
    safe_patterns: Sequence[Pattern[str]] = (),
) -> None:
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
            _scan_url_creds(rel, ln, section or "<toml>", cleaned, violations, safe_patterns)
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
        _check_config_entry(
            rel, ln, full_key, parent_key, _strip_quotes(val_raw), violations, flow_sep="=", safe_patterns=safe_patterns
        )


def _scan_ini_file(
    file_path: Path,
    rel: str,
    violations: List[Violation],
    safe_patterns: Sequence[Pattern[str]] = (),
) -> None:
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
        sep = _find_unquoted_sep(cleaned, "=")
        if sep <= 0:
            sep = _find_unquoted_sep(cleaned, ":")
        if sep <= 0:
            _scan_url_creds(rel, ln, section or "<ini>", cleaned, violations, safe_patterns)
            continue
        key = _strip_quotes(cleaned[:sep].strip())
        val = _strip_quotes(cleaned[sep + 1 :].strip())
        full_key = f"{section}.{key}" if section else key
        parent_key = section.rsplit(".", 1)[-1] if section else ""
        _check_config_entry(rel, ln, full_key, parent_key, val, violations, safe_patterns=safe_patterns)


def _discover_env_and_config_files(
    project_root: Path,
    security_root: Path,
    real_root: Path,
) -> Tuple[List[Path], List[Path]]:
    env_candidates: List[Tuple[Path, str]] = []
    config_files: List[Path] = []
    seen_real_cfg: Set[Path] = set()

    def walk_env(cur: Path, depth: int) -> None:
        if not _is_safe_dir(cur, real_root):
            return
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            if entry.is_symlink():
                continue
            if entry.is_file() and entry.name.startswith(".env") and not EXAMPLE_SUFFIX_RE.search(entry.name):
                if _is_safe_file(entry, real_root):
                    rel = normalize_path(os.path.relpath(str(entry), str(security_root)))
                    env_candidates.append((entry, rel))
            elif (
                entry.is_dir()
                and depth < MAX_ENV_DISCOVERY_DEPTH
                and entry.name not in DEFAULT_IGNORED_DIRS
                and entry.name not in TEST_DIR_NAMES
            ):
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
                if real_f not in seen_real_cfg:
                    seen_real_cfg.add(real_f)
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
                    if real_f not in seen_real_cfg:
                        seen_real_cfg.add(real_f)
                        config_files.append(entry)
            elif entry.is_dir():
                if entry.name in DEFAULT_IGNORED_DIRS or entry.name in TEST_DIR_NAMES:
                    continue
                if entry.name in CONFIG_DIR_NAMES:
                    walk_config_tree(entry)
                else:
                    discover_config_roots(entry, depth + 1)

    walk_env(project_root, 0)
    ignored_env = filter_git_ignored_untracked(security_root, [rel for _, rel in env_candidates])
    env_files: List[Path] = []
    seen_real_env: Set[Path] = set()
    for entry, rel in env_candidates:
        if rel in ignored_env:
            continue
        real_f = entry.resolve()
        if real_f not in seen_real_env:
            seen_real_env.add(real_f)
            env_files.append(entry)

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


def _extract_balanced_rhs(text: str, start_pos: int) -> str:
    rest = text[start_pos:].lstrip()
    if not rest:
        return ""
    if rest[0] in ("(", "["):
        open_ch = rest[0]
        close_ch = ")" if open_ch == "(" else "]"
        depth = 0
        quote = ""
        i = 0
        while i < len(rest):
            ch = rest[i]
            if quote:
                if ch == "\\" and i + 1 < len(rest):
                    i += 2
                    continue
                if ch == quote:
                    quote = ""
            elif ch in ('"', "'"):
                quote = ch
            elif ch == "#":
                nl = rest.find("\n", i)
                if nl == -1:
                    break
                i = nl + 1
                continue
            elif ch == open_ch:
                depth += 1
            elif ch == close_ch:
                depth -= 1
                if depth == 0:
                    return rest[: i + 1]
            i += 1
        return rest
    nl = rest.find("\n")
    return rest if nl == -1 else rest[:nl]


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
        dm = re.search(r"^\s*down_revision\s*(?::[^=]+)?=\s*", raw_text, re.MULTILINE)
        if dm:
            rhs = _extract_balanced_rhs(raw_text, dm.end())
            down_revs = re.findall(r"['\"]([^'\"]+)['\"]", rhs)
        return rev, down_revs


def _ast_call_name(func: ast.AST) -> Tuple[Optional[str], Optional[str]]:
    if isinstance(func, ast.Attribute):
        owner = func.value.id if isinstance(func.value, ast.Name) else None
        return owner, func.attr
    if isinstance(func, ast.Name):
        return None, func.id
    return None, None


def _ast_extract_strings(node: ast.AST, str_vars: Dict[str, str]) -> List[str]:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.JoinedStr):
        joined = "".join(
            p.value for p in node.values if isinstance(p, ast.Constant) and isinstance(p.value, str)
        )
        return [joined] if joined else []
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = "".join(_ast_extract_strings(node.left, str_vars))
        right = "".join(_ast_extract_strings(node.right, str_vars))
        return [left + right] if (left or right) else []
    if isinstance(node, ast.Name) and node.id in str_vars:
        return [str_vars[node.id]]
    if isinstance(node, (ast.List, ast.Tuple)):
        out: List[str] = []
        for elt in node.elts:
            out.extend(_ast_extract_strings(elt, str_vars))
        return out
    return []


def _find_destructive_ddl_tokens(raw_text: str, is_alembic: bool) -> Optional[int]:
    try:
        tokens = [
            tok
            for tok in tokenize.generate_tokens(io.StringIO(raw_text).readline)
            if tok.type not in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT, tokenize.ENCODING)
        ]
    except (tokenize.TokenError, IndentationError, TabError):
        return None

    sql_call_depths: List[int] = []
    paren_depth = 0
    for idx, tok in enumerate(tokens):
        if tok.type == tokenize.OP and tok.string == "(":
            prev = tokens[idx - 1] if idx > 0 else None
            if prev is not None and prev.type == tokenize.NAME and prev.string in SQL_EXEC_CALL_NAMES:
                sql_call_depths.append(paren_depth + 1)
            paren_depth += 1
        elif tok.type == tokenize.OP and tok.string == ")":
            if sql_call_depths and sql_call_depths[-1] == paren_depth:
                sql_call_depths.pop()
            paren_depth = max(0, paren_depth - 1)
        elif tok.type == tokenize.NAME:
            if idx + 2 < len(tokens) and tokens[idx + 1].type == tokenize.OP and tokens[idx + 1].string == ".":
                attr_tok = tokens[idx + 2]
                if is_alembic and tok.string == "op" and attr_tok.type == tokenize.NAME and attr_tok.string == "drop_table":
                    return tok.start[0]
                if (
                    not is_alembic
                    and tok.string == "migrations"
                    and attr_tok.type == tokenize.NAME
                    and attr_tok.string == "DeleteModel"
                ):
                    return tok.start[0]
        elif tok.type == tokenize.STRING and sql_call_depths:
            try:
                val = ast.literal_eval(tok.string)
            except (SyntaxError, ValueError):
                val = tok.string
            if isinstance(val, str) and SQL_DESTRUCTIVE_RE.search(val):
                return tok.start[0]
    return None


def _find_destructive_ddl_line(raw_text: str, is_alembic: bool) -> Optional[int]:
    if ALLOW_DESTRUCTIVE_RE.search(raw_text):
        return None
    try:
        tree = ast.parse(raw_text)
    except SyntaxError:
        return _find_destructive_ddl_tokens(raw_text, is_alembic)

    str_vars: Dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            strs = _ast_extract_strings(node.value, str_vars)
            if len(strs) == 1:
                str_vars[node.targets[0].id] = strs[0]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
            strs = _ast_extract_strings(node.value, str_vars)
            if len(strs) == 1:
                str_vars[node.target.id] = strs[0]

    calls = sorted((n for n in ast.walk(tree) if isinstance(n, ast.Call)), key=lambda c: getattr(c, "lineno", 1))
    for call in calls:
        owner, attr = _ast_call_name(call.func)
        if is_alembic and attr == "drop_table" and owner in ("op", None):
            return call.lineno
        if not is_alembic and attr == "DeleteModel" and owner in ("migrations", None):
            return call.lineno
        if attr in SQL_EXEC_CALL_NAMES:
            arg_nodes: List[ast.AST] = list(call.args) + [kw.value for kw in call.keywords]
            for arg in arg_nodes:
                for sql_text in _ast_extract_strings(arg, str_vars):
                    if SQL_DESTRUCTIVE_RE.search(sql_text):
                        return call.lineno
    return None


def _discover_migration_dirs(project_root: Path, real_root: Path) -> Tuple[List[Path], List[Path]]:
    alembic_dirs: List[Path] = []
    django_dirs: List[Path] = []

    def walk(cur: Path) -> None:
        if not _is_safe_dir(cur, real_root):
            return
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            if entry.is_symlink() or not entry.is_dir():
                continue
            if entry.name in DEFAULT_IGNORED_DIRS or entry.name in TEST_DIR_NAMES:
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
    is_alembic: bool,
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
    bad_line = _find_destructive_ddl_line(raw_text, is_alembic=is_alembic)
    if bad_line is not None:
        violations.append(
            Violation(
                destructive_rule_id,
                rel_sec,
                bad_line,
                f"{destructive_anchor_prefix}:{rel_sec}",
                f"Unapproved destructive operation in {destructive_label} '{rel_sec}'",
                "If brand-new unmerged migration and intentional, add `# guardrail-allow: destructive-ddl` "
                "(never edit deployed migrations; initialize legacy checksums once with --update-baseline)",
            )
        )
    return rel_sec


def fix_migration_manifest(
    project_root: Path,
    security_root: Optional[Path] = None,
    guardrails_dir: Optional[Path] = None,
) -> int:
    """Append LF-normalized SHA-256 checksums for new safe unarchived migrations without altering existing entries."""
    sec_root = security_root if security_root is not None else project_root
    g_dir = guardrails_dir if guardrails_dir is not None else GUARDRAILS_DIR
    manifest_path = g_dir / "baselines" / "migrations.checksums.txt"
    existing_manifest = _load_migration_manifest(manifest_path)
    real_root = sec_root.resolve()
    alembic_dirs, django_dirs = _discover_migration_dirs(project_root, real_root)
    new_entries: List[str] = []

    for versions_dir in alembic_dirs:
        for mig in sorted(versions_dir.iterdir(), key=lambda p: p.name):
            if mig.name == "__init__.py" or mig.suffix != ".py" or not _is_safe_file(mig, real_root):
                continue
            rel_sec = normalize_path(os.path.relpath(str(mig), str(sec_root)))
            rel_proj = normalize_path(os.path.relpath(str(mig), str(project_root)))
            if rel_sec in existing_manifest or rel_proj in existing_manifest:
                continue
            raw_text = mig.read_text(encoding="utf-8", errors="replace")
            if _find_destructive_ddl_line(raw_text, is_alembic=True) is not None:
                continue
            new_entries.append(f"{rel_sec}={_sha256_lf_normalized(mig)}")

    for mig_dir in django_dirs:
        for mig in sorted(mig_dir.iterdir(), key=lambda p: p.name):
            if not DJANGO_MIG_RE.match(mig.name) or not _is_safe_file(mig, real_root):
                continue
            rel_sec = normalize_path(os.path.relpath(str(mig), str(sec_root)))
            rel_proj = normalize_path(os.path.relpath(str(mig), str(project_root)))
            if rel_sec in existing_manifest or rel_proj in existing_manifest:
                continue
            raw_text = mig.read_text(encoding="utf-8", errors="replace")
            if _find_destructive_ddl_line(raw_text, is_alembic=False) is not None:
                continue
            new_entries.append(f"{rel_sec}={_sha256_lf_normalized(mig)}")

    if not new_entries:
        return 0
    new_entries.sort()
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    existing_bytes = manifest_path.read_bytes() if manifest_path.exists() else b""
    prefix = b"\n" if existing_bytes and not existing_bytes.endswith((b"\n", b"\r")) else b""
    payload = ("\n".join(new_entries) + "\n").encode("utf-8")
    with manifest_path.open("ab") as fh:
        fh.write(prefix + payload)
    return len(new_entries)


def bootstrap_migration_manifest(
    project_root: Path,
    security_root: Optional[Path] = None,
    guardrails_dir: Optional[Path] = None,
) -> Optional[Path]:
    """Initialize migrations.checksums.txt on --update-baseline if missing and migrations exist."""
    sec_root = security_root if security_root is not None else project_root
    g_dir = guardrails_dir if guardrails_dir is not None else GUARDRAILS_DIR
    manifest_path = g_dir / "baselines" / "migrations.checksums.txt"
    if manifest_path.exists():
        return None
    real_root = sec_root.resolve()
    alembic_dirs, django_dirs = _discover_migration_dirs(project_root, real_root)
    entries: List[str] = []
    for versions_dir in alembic_dirs:
        for mig in sorted(versions_dir.iterdir(), key=lambda p: p.name):
            if mig.name == "__init__.py" or mig.suffix != ".py" or not _is_safe_file(mig, real_root):
                continue
            rel_sec = normalize_path(os.path.relpath(str(mig), str(sec_root)))
            entries.append(f"{rel_sec}={_sha256_lf_normalized(mig)}")
    for mig_dir in django_dirs:
        for mig in sorted(mig_dir.iterdir(), key=lambda p: p.name):
            if not DJANGO_MIG_RE.match(mig.name) or not _is_safe_file(mig, real_root):
                continue
            rel_sec = normalize_path(os.path.relpath(str(mig), str(sec_root)))
            entries.append(f"{rel_sec}={_sha256_lf_normalized(mig)}")
    if not entries:
        return None
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    with manifest_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(sorted(entries)) + "\n")
    return manifest_path


def scan_config_and_migrations(
    project_root: Path,
    security_root: Optional[Path] = None,
    guardrails_dir: Optional[Path] = None,
) -> Tuple[List[Violation], int]:
    """Run Part A (config/.env plaintext secrets) and Part B (Alembic & Django migration integrity)."""
    sec_root = security_root if security_root is not None else project_root
    g_dir = guardrails_dir if guardrails_dir is not None else GUARDRAILS_DIR
    real_root = sec_root.resolve()
    safe_patterns = load_secret_safe_patterns(sec_root)
    violations: List[Violation] = []
    checked = 0

    env_files, config_files = _discover_env_and_config_files(project_root, sec_root, real_root)
    for env_file in env_files:
        checked += 1
        rel = normalize_path(os.path.relpath(str(env_file), str(sec_root)))
        _scan_env_file(env_file, rel, violations, safe_patterns)

    for cfg in config_files:
        checked += 1
        rel = normalize_path(os.path.relpath(str(cfg), str(sec_root)))
        ext = cfg.suffix.lower()
        if ext in {".yml", ".yaml"}:
            _scan_yaml_file(cfg, rel, violations, safe_patterns)
        elif ext == ".toml":
            _scan_toml_file(cfg, rel, violations, safe_patterns)
        else:
            _scan_ini_file(cfg, rel, violations, safe_patterns)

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
                True,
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
                False,
                "django-destructive-ddl",
                "django-ddl",
                "Django migration",
                violations,
            )
            if not DJANGO_SQUASHED_RE.match(mig.name):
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
                    "Restore archived migration file (or manually remove intentionally retired entry from "
                    "scripts/guardrails/baselines/migrations.checksums.txt)",
                )
            )

    return violations, checked


def run_self_test() -> int:
    assert not is_plaintext_secret_value("ENC=(abc)") and is_plaintext_secret_value("plain99")
    assert _is_non_secret_key("token_provider") and not _is_non_secret_key("provider_secret")
    assert parse_cli_args(["--fix"], allow_runner_flags=False, allow_baseline_flags=True).fix
    # guardrails:selftest-full-start
    tmp_dir = Path(tempfile.mkdtemp(prefix="check-config-mig-py-"))
    try:
        # 1. Config & .env plaintext secrets, URL creds, docker-compose/YAML block scalars/lists, INI, gitignore
        repo = tmp_dir / "repo"
        (repo / "config").mkdir(parents=True)
        (repo / "tests" / "fixtures").mkdir(parents=True)
        (repo / "tests" / "alembic" / "versions").mkdir(parents=True)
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

        # Ignored test fixture & test migration dir must NOT be scanned
        (repo / "tests" / "fixtures" / "secret.yml").write_text("db:\n  password: test_only_val\n", encoding="utf-8")
        (repo / "tests" / "alembic" / "versions" / "0001_test.py").write_text(
            'revision = "t1"\nop.drop_table("test_only")\n', encoding="utf-8"
        )

        # Config YAML: block scalars, docker-compose list env, ${VAR:-...}, !ENV, Jinja, numeric password,
        # and provider/cookie/column secrets (must NOT be over-excluded!)
        (repo / ".guardrails").mkdir(parents=True)
        (repo / ".guardrails" / "manifest.json").write_text(
            '{"secretSafePatterns": ["^MYCORP_SEC:[A-Za-z0-9_-]+$"]}\n',
            encoding="utf-8",
        )
        (repo / "config" / "app.yml").write_text(
            "\n".join([
                "auth:",
                "  enable_token: true",
                "  token_ttl: 300",
                "  password_encoder: bcrypt",
                "  secret_key: ${APP_SECRET}",
                "  api_key: changeme",
                '  encryption_key: "ENC(abcdef)"',
                '  eq_empty_secret: "ENC=()"',
                '  eq_secret: "ENC=(abc123)"',
                "  sm4_secret: SM4(deadbeef)",
                "  kms_secret: kms://prod/key",
                "  corp_secret: MYCORP_SEC:prod_01",
                "  private_key: <inject-at-runtime>",
                "  token_url: https://svc:urlSecret99@auth.example.com/tok",
                "  nested: { signing_key: inlineYamlSecret99 }",
                "  banner: |-",
                "    password: prose_not_a_secret",
                "    secret: still_prose",
                "  provider_secret: provSecret99",
                "  cookie_secret: cookieSecret99",
                "  column_encryption_key: colEncKey99",
                "  numeric_password: 123456",
            ])
            + "\n",
            encoding="utf-8",
        )
        (repo / "docker-compose.yml").write_text(
            "\n".join([
                "services:",
                "  db:",
                "    environment:",
                "      MYSQL_ALLOW_EMPTY_PASSWORD: \"yes\"",
                "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-changeme}",
                "      ALT_PASSWORD: ${ALT_PASSWORD:-}",
                "      BAD_FALLBACK_SECRET: ${BAD_OPT:-hardcoded_fb_99}",
                "      API_KEY: !ENV ${MY_API_KEY}",
                '      JINJA_SECRET: "{{ vault_secret }}"',
                "      - API_TOKEN=list_item_secret_99",
                "      - SAFE_ENV_REF=${RUNTIME_TOKEN}",
            ])
            + "\n",
            encoding="utf-8",
        )
        (repo / "settings.toml").write_text(
            '[database]\npassword = "toml_secret_val"\nport = 5432\n',
            encoding="utf-8",
        )
        (repo / "app.ini").write_text(
            "[app]\nendpoint = https://user:iniUrlSecret99@api.example.com/v1\nhttps://safe.example.com/docs\n",
            encoding="utf-8",
        )

        # 2. Alembic migrations: archived LF-normalized + multi-head + duplicate rev + unapproved op.drop_table
        #    + non-SQL help_text string (must NOT trigger) + multiline down_revision with Py3.10 union hint
        alembic_ver = repo / "alembic" / "versions"
        alembic_ver.mkdir(parents=True)
        m1_lf = 'revision = "0001"\ndown_revision = None\n# op.drop_table("safe_comment")\n'
        m1_sha = hashlib.sha256(m1_lf.encode("utf-8")).hexdigest()
        (alembic_ver / "0001_init.py").write_bytes(m1_lf.replace("\n", "\r\n").encode("utf-8"))
        (alembic_ver / "0002_a.py").write_text(
            '"""Do not truncate this docstring."""\n'
            'revision = "0002"\ndown_revision = "0001"\n'
            'help_text = "Do not truncate this string"\n',
            encoding="utf-8",
        )
        (alembic_ver / "0002_b.py").write_text(
            'revision = "0002"\ndown_revision = "0001"\nop.drop_table("users")\n',
            encoding="utf-8",
        )
        (alembic_ver / "0003_branch.py").write_text(
            'revision = "0003"\ndown_revision = "0001"\n',
            encoding="utf-8",
        )
        (alembic_ver / "0004_exec.py").write_text(
            'revision = "0004"\ndown_revision = "0003"\n'
            'def upgrade():\n    op.execute("DROP TABLE temp_cache")\n',
            encoding="utf-8",
        )

        # 3. Django migrations: duplicate prefix + squashed exemption + unapproved DeleteModel + RunSQL
        django_mig = repo / "orders" / "migrations"
        django_mig.mkdir(parents=True)
        (django_mig / "0001_initial.py").write_text("# initial\n", encoding="utf-8")
        (django_mig / "0001_squashed_0002_auto.py").write_text("# squashed must not collide\n", encoding="utf-8")
        (django_mig / "0002_add.py").write_text("# add\n", encoding="utf-8")
        (django_mig / "0002_drop.py").write_text("operations = [migrations.DeleteModel('Order')]\n", encoding="utf-8")
        (django_mig / "0003_sql.py").write_text('operations = [migrations.RunSQL("TRUNCATE TABLE audit")]\n', encoding="utf-8")

        # Verify bootstrap_migration_manifest initializes missing manifest and never overwrites existing one
        boot_path = bootstrap_migration_manifest(repo, repo, g_dir)
        if boot_path is None or not boot_path.is_file():
            raise AssertionError("bootstrap_migration_manifest failed to initialize manifest")
        if bootstrap_migration_manifest(repo, repo, g_dir) is not None:
            raise AssertionError("bootstrap_migration_manifest must not overwrite existing manifest")
        # Now set manifest to only 0001_init.py so 0002_b/0004_exec/django are scanned for destructive DDL
        with (g_dir / "baselines" / "migrations.checksums.txt").open("w", encoding="utf-8", newline="\n") as fh:
            fh.write(f"alembic/versions/0001_init.py={m1_sha}\n")

        violations, _ = scan_config_and_migrations(repo, repo, g_dir)
        rules = [v.rule_id for v in violations]
        anchors = {v.anchor for v in violations}
        formatted = "\n".join(v.format() for v in violations)

        for leaked in (
            "ignored_local_99",
            "staging_secret_99",
            "tracked_secret_99",
            "urlSecret99",
            "inlineYamlSecret99",
            "toml_secret_val",
            "list_item_secret_99",
            "hardcoded_fb_99",
            "iniUrlSecret99",
        ):
            if leaked in formatted:
                raise AssertionError(f"Output leaked secret value: {leaked}")
        if any(".env.local" in v.rel_path for v in violations):
            raise AssertionError("Gitignored untracked .env.local should have been skipped")
        if any("tests/" in v.rel_path for v in violations):
            raise AssertionError("tests/ fixture or migration dir should have been skipped")
        if any("0002_a.py" in v.rel_path and v.rule_id == "alembic-destructive-ddl" for v in violations):
            raise AssertionError("help_text / docstring in 0002_a.py must NOT trigger alembic-destructive-ddl")
        if any("prose_not_a_secret" in v.anchor or "app.banner" in v.anchor or "auth.password" in v.anchor for v in violations):
            raise AssertionError("YAML block scalar prose must NOT trigger secret violation")

        for expected_anchor in (
            "config-key:JWT_SIGNING_KEY",
            "config-key:MASTER_KEY",
            "config-key:auth.nested.signing_key",
            "config-key:auth.provider_secret",
            "config-key:auth.cookie_secret",
            "config-key:auth.column_encryption_key",
            "config-key:auth.numeric_password",
            "config-key:services.db.environment.BAD_FALLBACK_SECRET",
            "config-key:services.db.environment.API_TOKEN",
            "config-key:database.password",
            "url-cred:auth.token_url",
            "url-cred:app.endpoint",
            "alembic-dup:0002",
            "alembic-heads:0002,0004",
            "alembic-ddl:alembic/versions/0002_b.py",
            "alembic-ddl:alembic/versions/0004_exec.py",
            "django-dup:0002",
            "django-ddl:orders/migrations/0002_drop.py",
            "django-ddl:orders/migrations/0003_sql.py",
        ):
            if expected_anchor not in anchors:
                raise AssertionError(f"Missing expected anchor {expected_anchor} in {sorted(anchors)}")

        for unexpected_anchor in (
            "config-key:services.db.environment.MYSQL_ALLOW_EMPTY_PASSWORD",
            "config-key:services.db.environment.POSTGRES_PASSWORD",
            "config-key:services.db.environment.ALT_PASSWORD",
            "config-key:services.db.environment.API_KEY",
            "config-key:services.db.environment.JINJA_SECRET",
            "config-key:services.db.environment.SAFE_ENV_REF",
            "config-key:auth.eq_empty_secret",
            "config-key:auth.eq_secret",
            "config-key:auth.sm4_secret",
            "config-key:auth.kms_secret",
            "config-key:auth.corp_secret",
            "config-key:app.https",
            "django-dup:0001",
        ):
            if unexpected_anchor in anchors:
                raise AssertionError(f"Unexpected false-positive anchor {unexpected_anchor}")

        # Verify BaselineRatchet non-collision: 2 distinct secret keys in same file do NOT collapse to <REDACTED>
        col_dir = tmp_dir / "collision"
        col_dir.mkdir(parents=True)
        (col_dir / ".env").write_text("DB_PASSWORD=secret1\nAPI_SECRET=secret2\n", encoding="utf-8")
        col_v1, _ = scan_config_and_migrations(col_dir, col_dir, col_dir)
        if len(col_v1) != 2:
            raise AssertionError(f"Expected 2 secret violations, got {len(col_v1)}")
        fps = [v.fingerprint for v in col_v1]
        if fps[0] == fps[1] or any("<REDACTED>" in fp for fp in fps):
            raise AssertionError(f"Baseline fingerprints collided or redacted key name: {fps}")
        col_ratchet = BaselineRatchet(col_dir / "baselines" / "check_config_and_migrations.baseline.txt")
        col_ratchet.write_baseline(col_v1)
        if col_ratchet.evaluate(col_v1).unbaselined:
            raise AssertionError("Collision baseline evaluation failed")
        (col_dir / ".env").write_text("DB_PASSWORD=secret1\nBRAND_NEW_TOKEN=leak_999\n", encoding="utf-8")
        col_v2, _ = scan_config_and_migrations(col_dir, col_dir, col_dir)
        if len(col_ratchet.evaluate(col_v2).unbaselined) != 1:
            raise AssertionError("Replacing secret key A with brand-new key B MUST produce 1 unbaselined violation")

        # Test BaselineRatchet & prune_resolved
        ratchet = BaselineRatchet(g_dir / "baselines" / "check_config_and_migrations.baseline.txt")
        ratchet.write_baseline(violations)
        if ratchet.evaluate(violations).unbaselined:
            raise AssertionError("Baseline evaluation failed")
        if len(ratchet.evaluate([*violations, violations[0]]).unbaselined) != 1:
            raise AssertionError("Multiset ratchet missed duplicate violation")

        # Test multiline down_revision fallback regex (including Py3.10+ annotation syntax)
        ml_rev, ml_down = _parse_alembic_revisions(
            'revision: str = "0005"\ndown_revision: str | tuple[str, ...] | None = (\n    "0002",\n    "0004",\n)\n'
        )
        if ml_rev != "0005" or ml_down != ["0002", "0004"]:
            raise AssertionError(f"Multiline down_revision parse failed: rev={ml_rev}, down={ml_down}")

        # Merge Alembic heads, remove duplicate, allow destructive DDL, and tamper archived migration
        (alembic_ver / "0002_b.py").write_text(
            '# guardrail-allow: destructive-ddl\nrevision = "0002b"\ndown_revision = "0001"\nop.drop_table("users")\n',
            encoding="utf-8",
        )
        (alembic_ver / "0004_merge.py").write_text(
            'revision = "0004"\ndown_revision = (\n    "0002",\n    "0002b",\n    "0003",\n)\n',
            encoding="utf-8",
        )
        (alembic_ver / "0004_exec.py").unlink()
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

        # Deleted archived migration check + malformed Python migration tolerance
        (alembic_ver / "0001_init.py").unlink()
        (alembic_ver / "0005_bad_indent.py").write_text("revision = '0005'\n\t bad_indent\n", encoding="utf-8")
        third_rules = {v.rule_id for v in scan_config_and_migrations(repo, repo, g_dir)[0]}
        if "migration-deleted" not in third_rules:
            raise AssertionError("Expected migration-deleted when archived file is removed")

        # Empty repo returns checked == 0
        empty_dir = tmp_dir / "empty"
        empty_dir.mkdir(parents=True)
        if scan_config_and_migrations(empty_dir, empty_dir, empty_dir)[1] != 0:
            raise AssertionError("Expected 0 checked items on empty repo")

        # --fix appends new safe unarchived migration checksums without altering existing entries
        fix_repo = tmp_dir / "fix_repo"
        fix_ver = fix_repo / "alembic" / "versions"
        fix_ver.mkdir(parents=True)
        fix_g = fix_repo / "scripts" / "guardrails"
        (fix_g / "baselines").mkdir(parents=True)
        (fix_ver / "0001_init.py").write_text('revision = "0001"\ndown_revision = None\n', encoding="utf-8")
        new_lf = 'revision = "0002"\ndown_revision = "0001"\n'
        (fix_ver / "0002_new.py").write_bytes(new_lf.replace("\n", "\r\n").encode("utf-8"))
        (fix_ver / "0003_bad.py").write_text('revision = "0003"\ndown_revision = "0002"\nop.drop_table("x")\n', encoding="utf-8")
        manifest_file = fix_g / "baselines" / "migrations.checksums.txt"
        existing_header = "# keep-comment\nalembic/versions/0001_init.py=frozen_existing_hash\n"
        manifest_file.write_bytes(existing_header.encode("utf-8"))
        if fix_migration_manifest(fix_repo, fix_repo, fix_g) != 1:
            raise AssertionError("fix_migration_manifest should append exactly 1 new safe migration")
        after_fix = manifest_file.read_text(encoding="utf-8")
        expected_new_sha = hashlib.sha256(new_lf.encode("utf-8")).hexdigest()
        if not after_fix.startswith(existing_header) or f"alembic/versions/0002_new.py={expected_new_sha}" not in after_fix:
            raise AssertionError(f"fix_migration_manifest altered existing entries or missed new checksum: {after_fix}")
        if "0003_bad.py" in after_fix:
            raise AssertionError("fix_migration_manifest must not archive unapproved destructive migration")
        if not parse_cli_args(["--fix"], allow_runner_flags=False, allow_baseline_flags=True).fix:
            raise AssertionError("parse_cli_args should accept --fix")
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
    ratchet = BaselineRatchet(GUARDRAILS_DIR / "baselines" / f"{UNIT_NAME}.baseline.txt")
    try:
        violations, checked = scan_config_and_migrations(project_root, security_root, GUARDRAILS_DIR)
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2

    if opts.update_baseline:
        bootstrap_migration_manifest(project_root, security_root, GUARDRAILS_DIR)
        ratchet.write_baseline(violations)
        print(f"[PASS] {UNIT_NAME} baseline updated ({len(violations)} entries)")
        return 0
    if opts.fix:
        pruned = ratchet.prune_resolved(violations)
        added_migs = fix_migration_manifest(project_root, security_root, GUARDRAILS_DIR)
        if pruned > 0 or added_migs > 0:
            parts: List[str] = []
            if pruned > 0:
                parts.append(f"pruned {pruned} resolved baseline entry(s)")
            if added_migs > 0:
                parts.append(f"appended {added_migs} migration checksum(s)")
            print(f"[FIXED] {', '.join(parts)}")
            violations, checked = scan_config_and_migrations(project_root, security_root, GUARDRAILS_DIR)
    elif opts.prune_resolved:
        ratchet.prune_resolved(violations)
    if checked == 0 and not opts.prune_resolved and not opts.fix:
        print("[ERROR] check_config_and_migrations matched 0 config or migration files", file=sys.stderr)
        return 2

    res = ratchet.evaluate(violations)
    for v in res.unbaselined:
        print(v.format())
    if res.unbaselined:
        return 1
    print(f"[PASS] {UNIT_NAME} ({checked} items checked, {res.baselined_count} baselined)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

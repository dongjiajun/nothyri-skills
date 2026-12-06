#!/usr/bin/env python3
# @guardrails-version 3.0.0
# @guardrails-managed
"""Zero-dependency guardrail runner & helpers for Python >= 3.8 (`scripts/guardrails/check_runner.py`)."""

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple, Union
from urllib.parse import unquote

CHECK_FILE_RE = re.compile(r"^check[-_].+\.py$")
GOLDEN_PATH_RE = re.compile(r"<!--\s*GUARDRAIL:\s*golden-path=([^\s>]+)\s*-->")
COUNTER_RE = re.compile(r"<!--\s*GUARDRAIL:\s*([a-zA-Z0-9_-]+)=(\d+)\s*-->")
LINK_TITLE_RE = re.compile(r"^(.*?)\s+(?:\"[^\"]*\"|'[^']*')\s*$")
SECRET_PEM_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)"
)
SECRET_URL_RE = re.compile(
    r'''\b([a-z][a-z0-9+.-]{0,15}://[^/\s:@]{1,128}:)([^\s"<>]+)(@[^\s/"'<>@]+)''',
    re.IGNORECASE,
)
SECRET_TOKEN_RE = re.compile(
    r"((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}"
    r"|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}"
    r"|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})"
)
SECRET_BEARER_RE = re.compile(r"(\b(?:Authorization\s*[:=]\s*[\"']?)?Bearer\s+)([A-Za-z0-9._~+/=-]{8,})", re.IGNORECASE)
_KV_PREFIX = (
    r"(?<![a-z0-9_.-])([a-z0-9_.-]{0,64}(?:password|passwd|secret|token|api[_-]?key|access[_-]?key"
    r"|private[_-]?key|secret[_-]?key|signing[_-]?key|encrypt(?:ion)?[_-]?key|master[_-]?key))"
)
SECRET_DQ_KV_RE = re.compile(_KV_PREFIX + r'''(["']?\s*[:=]\s*)"((?:\\.|[^"\\\r\n])+)"''', re.IGNORECASE)
SECRET_SQ_KV_RE = re.compile(_KV_PREFIX + r"""(["']?\s*[:=]\s*)'((?:\\.|[^'\\\r\n])+)'""", re.IGNORECASE)
SECRET_UNQUOTED_KV_RE = re.compile(_KV_PREFIX + r"(\s*[:=]\s*)([^\"'\s,;}\]]+)", re.IGNORECASE)
DEFAULT_IGNORED_DIRS: Set[str] = {
    ".git", "node_modules", "target", "build", "dist", "out", ".gradle", ".venv", "venv", "__pycache__",
    ".next", ".nuxt", ".turbo", ".tox", ".nox", ".pytest_cache", ".mypy_cache", ".ruff_cache", "coverage", "htmlcov",
}


def should_ignore_dir(dir_name: Union[str, Path]) -> bool:
    return Path(dir_name).name in DEFAULT_IGNORED_DIRS


def normalize_path(file_path: Union[str, Path]) -> str:
    return str(file_path).replace("\\", "/")


def split_lines(raw: str) -> List[str]:
    if not raw:
        return []
    raw = raw[:-2] if raw.endswith("\r\n") else (raw[:-1] if raw.endswith("\n") else raw)
    return re.split(r"\r?\n", raw)


def redact_secrets(text: str) -> str:
    if not text:
        return ""
    s = SECRET_PEM_RE.sub("<REDACTED_PEM_KEY>", str(text))
    s = SECRET_URL_RE.sub(r"\1<REDACTED>\3", s)
    s = SECRET_TOKEN_RE.sub("<REDACTED_TOKEN>", s)
    s = SECRET_BEARER_RE.sub(r"\1<REDACTED_TOKEN>", s)
    s = SECRET_DQ_KV_RE.sub(r'\1\2"<REDACTED>"', s)
    s = SECRET_SQ_KV_RE.sub(r"\1\2'<REDACTED>'", s)
    return SECRET_UNQUOTED_KV_RE.sub(r"\1\2<REDACTED>", s)


def format_fail(rule_id: str, rel_path: Union[str, Path], line: int, message: str, fix: str) -> str:
    msg = redact_secrets(message)
    return f"[FAIL] {rule_id} {normalize_path(rel_path)}:{line} — {msg} | Fix: {redact_secrets(fix)}"


def is_within_root(candidate_path: Path, root_path: Path) -> bool:
    cand = os.path.abspath(str(candidate_path))
    root = os.path.abspath(str(root_path))
    if os.name == "nt":
        cand = cand[4:] if cand.startswith("\\\\?\\") else cand
        root = root[4:] if root.startswith("\\\\?\\") else root
    cand = os.path.normcase(cand)
    root = os.path.normcase(root)
    return cand == root or cand.startswith(root if root.endswith(os.sep) else root + os.sep)


def find_git_root(start_dir: Union[str, Path], fallback_root: Optional[Union[str, Path]] = None) -> Path:
    cur = Path(os.path.abspath(str(start_dir)))
    while not (cur / ".git").exists():
        if cur.parent == cur:
            target = fallback_root if fallback_root is not None else start_dir
            return Path(os.path.abspath(str(target)))
        cur = cur.parent
    return cur


def read_manifest(security_root: Optional[Union[str, Path]]) -> Dict[str, Any]:
    if not security_root:
        return {}
    try:
        root = Path(os.path.abspath(str(security_root)))
        p = root / ".guardrails" / "manifest.json"
        if p.is_symlink() or not is_within_root(p.resolve(), root.resolve()):
            return {}
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _update_fence(trimmed: str, fence: Optional[Tuple[str, int]]) -> Optional[Tuple[str, int]]:
    m = re.match(r"^(`{3,}|~{3,})(.*)$", trimmed)
    if fence is None:
        if not m:
            return None
        return None if m.group(1)[0] == "`" and m.group(1) in m.group(2) else (m.group(1)[0], len(m.group(1)))
    if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= fence[1] and not m.group(2).strip():
        return None
    return fence


def _is_escaped(text: str, idx: int) -> bool:
    bs = 0
    pos = idx - 1
    while pos >= 0 and text[pos] == "\\":
        bs += 1
        pos -= 1
    return (bs % 2) == 1


def _find_opening_bracket(line: str, close_idx: int) -> int:
    depth = 1
    pos = close_idx - 1
    while pos >= 0:
        if not _is_escaped(line, pos):
            if line[pos] == "]":
                depth += 1
            elif line[pos] == "[":
                depth -= 1
                if depth == 0:
                    return pos
        pos -= 1
    return -1


def _extract_links(line: str) -> List[str]:
    out: List[str] = []
    pos = 0
    while pos < len(line):
        j = line.find("](", pos)
        while j != -1 and _is_escaped(line, j):
            j = line.find("](", j + 2)
        if j == -1:
            break
        open_idx = _find_opening_bracket(line, j)
        prev = line[open_idx - 1] if open_idx > 0 else ""
        if open_idx == -1 or (prev.isascii() and (prev.isalnum() or prev == "_")):
            pos = j + 2
            continue
        depth, k, quote, in_ang = 1, j + 2, "", False
        while k < len(line) and depth > 0:
            ch = line[k]
            if ch == "\\":
                k += 2
                continue
            if quote:
                if ch == quote:
                    quote = ""
            elif in_ang:
                if ch == ">":
                    in_ang = False
            elif ch in ('"', "'"):
                quote = ch
            elif ch == "<":
                in_ang = True
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            k += 1
        if depth == 0:
            out.append(line[j + 2 : k - 1])
            pos = k
        else:
            pos = j + 2
    return out


def _clean_target(raw: str) -> str:
    s = raw.strip()
    if s.startswith("<") and ">" in s[1:]:
        s = s[1 : s.index(">")].strip()
    else:
        m = LINK_TITLE_RE.match(s)
        if m:
            s = m.group(1).strip()
    if not s or re.match(r"^(https?://|mailto:|#)", s, re.IGNORECASE):
        return ""
    return unquote(s.split("#", 1)[0].split("?", 1)[0].strip())


@dataclass(frozen=True)
class Violation:
    rule_id: str
    rel_path: str
    line: int
    anchor: str
    message: str
    fix: str

    def __post_init__(self) -> None:
        object.__setattr__(self, "rel_path", normalize_path(self.rel_path))
        object.__setattr__(self, "anchor", redact_secrets(self.anchor))
        object.__setattr__(self, "message", redact_secrets(self.message))
        object.__setattr__(self, "fix", redact_secrets(self.fix))

    @property
    def fingerprint(self) -> str:
        return f"{self.rule_id}|{self.rel_path}|{self.anchor}"

    def format(self) -> str:
        return format_fail(self.rule_id, self.rel_path, self.line, self.message, self.fix)


@dataclass
class RatchetResult:
    unbaselined: List[Violation]
    baselined_count: int
    resolved_count: int


def verify_index_markdown(
    security_root: Union[str, Path], index_file: Union[str, Path], counts_map: Optional[Dict[str, int]] = None,
) -> Tuple[List[Violation], int]:
    norm_root, norm_idx = Path(os.path.abspath(str(security_root))), Path(os.path.abspath(str(index_file)))
    rel_idx = normalize_path(os.path.relpath(str(norm_idx), str(norm_root))) if is_within_root(norm_idx, norm_root) else norm_idx.name
    if not norm_idx.is_file():
        return [Violation("index-exists", rel_idx, 1, "missing", "Engineering index missing", "Create index file")], 0
    real_root, real_idx = norm_root.resolve(), norm_idx.resolve()
    if not is_within_root(norm_idx, norm_root) or not is_within_root(real_idx, real_root):
        return [Violation("index-outside-root", rel_idx, 1, "outside-root", "Index escapes root", "Keep inside repo")], 0

    lines = split_lines(real_idx.read_text(encoding="utf-8", errors="replace"))
    violations: List[Violation] = []
    checked, fence, fence_start = 0, None, 0
    if len(lines) > 120:
        violations.append(Violation("index-line-budget", rel_idx, len(lines), "budget", f"Index has {len(lines)} lines", "Trim <= 120"))
    for ln, raw_line in enumerate(lines, start=1):
        next_fence = _update_fence(raw_line.strip(), fence)
        if fence is None and next_fence is not None:
            fence, fence_start = next_fence, ln
            continue
        if fence is not None:
            fence = next_fence
            continue
        cleaned = re.sub(r"`[^`\r\n]+`", "", raw_line)
        for gp in GOLDEN_PATH_RE.finditer(cleaned):
            checked += 1
            rel, ok = gp.group(1).strip(), False
            try:
                res = Path(os.path.abspath(str(norm_root / rel)))
                real_res = res.resolve()
                ok = is_within_root(res, norm_root) and res.is_file() and is_within_root(real_res, real_root) and real_res.read_bytes().strip() != b""
            except OSError:
                ok = False
            if not ok:
                violations.append(Violation("index-golden-path", rel_idx, ln, f"gp:{rel}", f"Golden path invalid: {rel}", "Fix path"))
        for raw_t in _extract_links(cleaned):
            target = _clean_target(raw_t)
            if not target:
                continue
            checked += 1
            ok = False
            try:
                res = Path(os.path.abspath(str(norm_idx.parent / target)))
                ok = is_within_root(res, norm_root) and res.exists() and is_within_root(res.resolve(), real_root)
            except OSError:
                ok = False
            if not ok:
                violations.append(Violation("index-broken-link", rel_idx, ln, f"link:{target}", f"Broken or escaped link: {raw_t.strip()}", "Fix relative link"))
        if counts_map is not None:
            for cm in COUNTER_RE.finditer(cleaned):
                checked, key, declared = checked + 1, cm.group(1), int(cm.group(2))
                if key not in counts_map:
                    violations.append(Violation("index-unknown-counter", rel_idx, ln, f"cnt:{key}", f"Unknown GUARDRAIL counter '{key}'", "Register key"))
                elif declared != counts_map[key]:
                    violations.append(Violation("index-counter-drift", rel_idx, ln, f"cnt:{key}", f"Counter '{key}' is {declared}, actual {counts_map[key]}", f"Set {key}={counts_map[key]}"))
    if fence is not None:
        violations.append(Violation("index-unclosed-fence", rel_idx, fence_start, "fence", f"Unclosed fence line {fence_start}", "Close fence"))
    if checked == 0 and not violations:
        violations.append(Violation("index-empty-checks", rel_idx, 1, "empty", "Index has 0 verifiable items", "Add links/golden-path"))
    return violations, checked


class BaselineRatchet:
    def __init__(self, baseline_file: Union[Path, str]) -> None:
        self.baseline_file = Path(baseline_file)

    def load_list(self) -> List[str]:
        if not self.baseline_file.exists():
            return []
        raw_lines = split_lines(self.baseline_file.read_text(encoding="utf-8", errors="replace"))
        return [line.strip() for line in raw_lines if line.strip() and not line.strip().startswith("#")]

    def write_baseline(self, violations: Iterable[Violation]) -> None:
        entries = sorted(v.fingerprint for v in violations)
        self.baseline_file.parent.mkdir(parents=True, exist_ok=True)
        with self.baseline_file.open("w", encoding="utf-8", newline="\n") as fh:
            fh.write(("\n".join(entries) + "\n") if entries else "")

    def prune_resolved(self, current_violations: Sequence[Violation]) -> int:
        existing, cur_counts, kept = self.load_list(), Counter(v.fingerprint for v in current_violations), []
        for fp in existing:
            if cur_counts[fp] > 0:
                kept.append(fp)
                cur_counts[fp] -= 1
        if len(kept) != len(existing) and self.baseline_file.exists():
            kept.sort()
            with self.baseline_file.open("w", encoding="utf-8", newline="\n") as fh:
                fh.write(("\n".join(kept) + "\n") if kept else "")
        return len(existing) - len(kept)

    def evaluate(self, violations: Sequence[Violation]) -> RatchetResult:
        base_counts, unbaselined, baselined_count = Counter(self.load_list()), [], 0
        for v in violations:
            if base_counts[v.fingerprint] > 0:
                baselined_count += 1
                base_counts[v.fingerprint] -= 1
            else:
                unbaselined.append(v)
        return RatchetResult(unbaselined, baselined_count, sum(base_counts.values()))


@dataclass
class CliOptions:
    self_test: bool = False
    update_baseline: bool = False
    prune_resolved: bool = False
    fix: bool = False
    warn: bool = False
    only: Optional[str] = None
    checks_dir: Optional[Path] = None


def parse_cli_args(
    argv: Sequence[str],
    allow_runner_flags: bool = True,
    allow_baseline_flags: bool = True,
) -> CliOptions:
    opts, i = CliOptions(), 0
    while i < len(argv):
        a = argv[i]
        if a == "--self-test":
            opts.self_test = True
        elif a == "--update-baseline" and allow_baseline_flags:
            opts.update_baseline = True
        elif a == "--prune-resolved" and allow_baseline_flags:
            opts.prune_resolved = True
        elif a == "--fix" and allow_baseline_flags:
            opts.fix = True
        elif a == "--warn" and allow_runner_flags:
            opts.warn = True
        elif a == "--only" and allow_runner_flags:
            i += 1
            if i >= len(argv):
                raise ValueError("--only requires value")
            opts.only = argv[i]
        elif a == "--checks-dir" and allow_runner_flags:
            i += 1
            if i >= len(argv):
                raise ValueError("--checks-dir requires path")
            opts.checks_dir = Path(argv[i]).resolve()
        else:
            raise ValueError(f"Unsupported or unknown argument: {a}")
        i += 1
    return opts


def discover_checks(
    checks_dir: Path, only_filter: Optional[str] = None, security_root: Optional[Path] = None,
) -> List[Path]:
    if not checks_dir.exists():
        return []
    if checks_dir.is_symlink():
        raise ValueError(f"Checks directory cannot be a symlink: {normalize_path(checks_dir)}")
    if not checks_dir.is_dir():
        return []
    real_dir = checks_dir.resolve()
    if security_root is not None and not is_within_root(real_dir, security_root.resolve()):
        raise ValueError(f"Checks directory escapes root: {normalize_path(checks_dir)}")
    return sorted([
        e for e in checks_dir.iterdir()
        if not e.is_symlink() and e.is_file() and is_within_root(e.resolve(), real_dir)
        and not e.name.startswith(("_", ".")) and CHECK_FILE_RE.match(e.name)
        and (only_filter is None or only_filter in e.name)
    ], key=lambda p: p.name)


def run_checks(
    check_files: Sequence[Path],
    forwarded_args: Sequence[str],
    runner_dir: Path,
    capture: bool = False,
    timeout_s: int = 30,
) -> Tuple[int, str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = f"{runner_dir}{os.pathsep}{env['PYTHONPATH']}" if env.get("PYTHONPATH") else str(runner_dir)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    final_code, chunks = 0, []
    for file in check_files:
        kw: Dict[str, object] = {
            "env": env, "text": True, "encoding": "utf-8", "errors": "replace",
            "stdout": subprocess.PIPE if capture else None, "stderr": subprocess.PIPE if capture else None,
        }
        if os.name != "nt":
            kw["start_new_session"] = True
        proc = subprocess.Popen([sys.executable, str(file), *forwarded_args], **kw)  # type: ignore[arg-type]
        try:
            out_t, err_t = proc.communicate(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                try:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True, timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            else:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            try:
                proc.kill()
            except OSError:
                pass
            proc.communicate()
            print(f"[ERROR] Check timed out after {timeout_s}s: {file.name}", file=sys.stderr)
            return 2, "".join(chunks)
        if capture:
            chunks.extend([out_t or "", err_t or ""])
        if proc.returncode is None or proc.returncode == 2 or proc.returncode < 0:
            return 2, "".join(chunks)
        if proc.returncode != 0:
            final_code = 1
    return final_code, "".join(chunks)


def _run_internal_self_test(runner_dir: Path) -> int:
    tmp_dir = Path(tempfile.mkdtemp(prefix="check-runner-py-"))
    try:
        oa, st = "sk" + "-proj-" + "0" * 20, "sk" + "_live_" + "1" * 24
        gg, gh = "AIza" + "Sy" + "2" * 33, "github" + "_pat_" + "3" * 20
        aw, jw = "ASIA" + "4" * 16, "eyJ" + "hbGciOiJIUzI1NiJ9.payload123.sig456"
        hdr, ftr = "-----BEGIN ", "-----END "
        sample = "\n".join([
            'db_password="my secret pass"', "api_key: 'x y'", '{"secret": "k1,k2"}',
            '{"password": "my \\"secret\\" pass"}', "SIGNING_KEY=topsecretvalue123",
            f"Authorization: Bearer {jw}", f"openai={oa}", f"stripe={st}", f"gkey={gg}", f"gh={gh}", f"aws={aw}",
            "url=mysql://root:s3cr3t@localhost/app", "url2=postgres://user:p@ssw0rd@db.example.com/app",
            f"{hdr}RSA PRIVATE KEY-----\nMIIEow\n{ftr}RSA PRIVATE KEY-----",
            f"{hdr}PGP PRIVATE KEY BLOCK-----\npgpBodyData\n{ftr}PGP PRIVATE KEY BLOCK-----",
        ])
        red = redact_secrets(sample)
        for leak in (
            "my secret pass", "x y", "k1,k2", '\\"secret\\"', "topsecretvalue123", "payload123",
            oa, st, gg, gh, aw, "s3cr3t", "p@ssw0rd", "MIIEow", "pgpBodyData",
        ):
            if leak in red:
                raise AssertionError(f"Redaction leaked: {leak}")
        if "@db.example.com/app" not in red:
            raise AssertionError("URL host corrupted")
        t0 = time.monotonic()
        redos_out = redact_secrets("a" * 20000 + 'password="unclosed')
        if (time.monotonic() - t0) >= 0.5 or not redos_out.endswith('password="unclosed'):
            raise AssertionError("ReDoS check failed")
        ratchet, v1 = BaselineRatchet(tmp_dir / "b.txt"), Violation("r", "a.py", 1, "a", "m", "f")
        ratchet.write_baseline([v1])
        if len(ratchet.evaluate([v1, v1]).unbaselined) != 1:
            raise AssertionError("Multiset duplicate leak")
        with ratchet.baseline_file.open("a", encoding="utf-8") as fh:
            fh.write("# keep\n")
        if ratchet.prune_resolved([v1]) != 0 or "# keep" not in ratchet.baseline_file.read_text(encoding="utf-8"):
            raise AssertionError("prune_resolved wrote when 0 resolved")
        ratchet.prune_resolved([])
        if ratchet.load_list():
            raise AssertionError("prune_resolved failed")
        repo = tmp_dir / "repo"
        (repo / "docs").mkdir(parents=True)
        (repo / "a.bin").write_bytes(b"\x80\xff non-utf8 \n")
        idx = repo / "docs" / "index.md"
        idx.write_text("<!-- empty -->\n", encoding="utf-8")
        if verify_index_markdown(repo, idx, {})[0][0].rule_id != "index-empty-checks":
            raise AssertionError("Empty index should fail")
        nested = '[![b](../a.bin "step 1)")](../a.bin) `<!-- GUARDRAIL: typo=1 -->`'
        ok_doc = "\n".join(
            ["line"] * 116 + [nested, "<!-- GUARDRAIL: golden-path=a.bin -->", "<!-- GUARDRAIL: ok=1 -->"]
        ) + "\n"
        idx.write_text(ok_doc, encoding="utf-8")
        if verify_index_markdown(repo, idx, {"ok": 1})[0]:
            raise AssertionError("120-line / nested link / binary GP failed")
        if verify_index_markdown(repo, idx, {})[0][0].rule_id != "index-unknown-counter":
            raise AssertionError("Unknown counter should fail")
        if find_git_root(repo / "docs", repo) != Path(os.path.abspath(str(repo))):
            raise AssertionError("find_git_root fallback failed")
        if read_manifest(repo) != {}:
            raise AssertionError("Missing manifest must return {}")
        (repo / ".guardrails").mkdir(parents=True, exist_ok=True)
        (repo / ".guardrails" / "manifest.json").write_text("{bad", encoding="utf-8")
        if read_manifest(repo) != {}:
            raise AssertionError("Invalid manifest must return {}")
        (repo / ".guardrails" / "manifest.json").write_text('{"mode":"warn"}', encoding="utf-8")
        if read_manifest(repo).get("mode") != "warn":
            raise AssertionError("Valid manifest read failed")
        cli = parse_cli_args(["--fix", "--warn"])
        if not cli.fix or not cli.warn:
            raise AssertionError("CLI --fix/--warn parse failed")
        checks_dir = tmp_dir / "checks"
        checks_dir.mkdir()
        (checks_dir / "check_pass.py").write_text("print('[PASS] ok')\n", encoding="utf-8")
        if run_checks(discover_checks(checks_dir), [], runner_dir)[0] != 0:
            raise AssertionError("Run failed")
        print("[PASS] check_runner.py internal self-test verified")
        return 0
    except Exception as exc:  # noqa: BLE001
        print(f"[FAIL] check_runner.py self-test — {exc}", file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def main() -> int:
    try:
        opts = parse_cli_args(sys.argv[1:])
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2
    runner_dir = Path(__file__).resolve().parent
    checks_dir = opts.checks_dir if opts.checks_dir is not None else runner_dir / "checks"
    default_root = find_git_root(runner_dir, runner_dir.parent.parent)
    security_root = None if opts.checks_dir is not None else default_root
    try:
        if opts.self_test:
            if _run_internal_self_test(runner_dir) != 0:
                return 1
            if not checks_dir.is_dir():
                print("[PASS] check_runner.py self-test OK (0 child checks)")
                return 0
            children = discover_checks(checks_dir, opts.only, security_root)
            if not children:
                print("[ERROR] 0 child checks matched", file=sys.stderr)
                return 2
            code, _ = run_checks(children, ["--self-test"], runner_dir)
            if code == 0:
                print(f"[PASS] check_runner.py self-test OK ({len(children)} child checks)")
            return code
        if not checks_dir.is_dir():
            print(f"[ERROR] Checks dir missing: {normalize_path(checks_dir)}", file=sys.stderr)
            return 2
        checks = discover_checks(checks_dir, opts.only, security_root)
        if not checks:
            print("[ERROR] 0 checks matched", file=sys.stderr)
            return 2
        fwd = (
            (["--update-baseline"] if opts.update_baseline else [])
            + (["--prune-resolved"] if opts.prune_resolved else [])
            + (["--fix"] if opts.fix else [])
        )
        code, _ = run_checks(checks, fwd, runner_dir)
        if code == 0:
            print(f"[PASS] check_runner.py ({len(checks)} check(s) passed)")
        elif code == 1 and (opts.warn or read_manifest(security_root or default_root).get("mode") == "warn"):
            print("[WARN] guardrails running in warn mode (violations reported, exit 0)")
            return 0
        return code
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

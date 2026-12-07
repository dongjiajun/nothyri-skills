#!/usr/bin/env node
/**
 * @guardrails-version 3.1.0
 * @guardrails-managed
 * Minimal BaselineRatchet starter (`scripts/guardrails/checks/check-env-parity.mjs`).
 * Verifies process.env / import.meta.env keys against .env.example and scans .env* for secrets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BaselineRatchet,
  DEFAULT_IGNORED_DIRS,
  findGitRoot,
  formatFail,
  isWithinRoot,
  normalizePath,
  parseCliArgs,
  readManifest,
  splitLines,
} from '../check-runner.mjs';

const UNIT_NAME = 'check-env-parity';
const SRC_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const CANDIDATE_SRC_DIRS = [
  'src', 'app', 'pages', 'lib', 'server', 'api', 'components', 'utils', 'shared', 'workers', 'functions', 'config',
];
const WORKSPACE_ROOT_DIRS = ['apps', 'packages', 'services', 'libs'];
const TEST_DIR_NAMES = new Set(['__tests__', 'tests', 'test']);
const TEST_FILE_RE = /\.(?:test|spec)\.[^.]+$/i;
const MAX_DISCOVERY_DEPTH = 4;

const ENV_DECL_RE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/;
const ENV_DOT_REF_RE = /\b(?:process\.env|import\.meta\.env)\s*\??\.\s*([A-Z][A-Z0-9_]*)\b/g;
const ENV_BRACKET_REF_RE = /\b(?:process\.env|import\.meta\.env)(?:\s*\?\.)?\s*\[\s*(['"])([A-Z][A-Z0-9_]*)\1\s*\]/g;
const ENV_DESTRUCTURE_RE = /\{([^{}]*)\}\s*=\s*(?:process\.env|import\.meta\.env)\b/g;

const SENSITIVE_ENV_KEY_RE = new RegExp(
  '(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key'
    + '|secret[_-]?key|signing[_-]?key|encrypt(?:ion)?[_-]?key|master[_-]?key)$',
  'i',
);
const NON_SECRET_PREFIX_RE = new RegExp(
  '^(?:max|min|expire|ttl|timeout|header|param|query|field|claim|prefix|suffix|type|alg|algorithm'
    + '|format|mode|strategy|encoder|issuer|subject|audience|name|path|file|location|url|uri|endpoint)[_-]',
  'i',
);
const NON_SECRET_BOOL_PREFIX_RE = /(?:^|[_-])(?:allow|enable|disable|require|use|has|is)[_-]/i;
const NON_SECRET_SUFFIX_RE = new RegExp(
  '[_-](?:header|param|query|prefix|suffix|ttl|timeout|expire|expiration|seconds|millis|ms'
    + '|minutes|hours|days|type|alg|algorithm|format|mode|strategy|encoder|issuer|subject'
    + '|audience|provider|name|path|file|location|url|uri|endpoint|enabled|disabled|required|length|size|count)$',
  'i',
);
const URL_CRED_RE = /:\/\/[^/\s:@"']*:([^/\s@"']+)@/g;
const PLACEHOLDER_WORD_RE = /^(?:changeme|change_me|your_.*|placeholder|example)$/i;
const SAFE_SECRET_WRAPPER_RE = /^(?:ENC|DEC|CIPHER|ENCRYPT(?:ED)?|SM4|AES|RSA|KMS|VAULT)\s*=?\s*(?:\([^)\r\n]*\)|\[[^\]\r\n]*\]|\{[^}\r\n]*\})$/i;
const SAFE_SECRET_SCHEME_RE = /^(?:(?:kms|vault|sm|secretsmanager|aws-sm|gcp-sm|azure-kv|nacos|apollo):\/\/|ref\+[a-z0-9_-]+:\/\/|arn:aws:(?:secretsmanager|kms|ssm):)\S+$/i;

const STD_RUNTIME_VARS = new Set([
  'NODE_ENV', 'CI', 'PORT', 'HOST', 'HOME', 'PATH', 'PWD', 'TZ', 'DEBUG', 'MODE', 'BASE_URL', 'DEV', 'PROD', 'SSR',
  'USER', 'USERNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA',
  'USERPROFILE', 'HOSTNAME', 'NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'ALL_PROXY', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'INIT_CWD', 'npm_package_version', 'npm_package_name',
  'npm_lifecycle_event', 'NEXT_RUNTIME', 'NEXT_PHASE', 'VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'VERCEL_REGION',
  'GITHUB_ACTIONS', 'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_REPOSITORY', 'GITLAB_CI', 'AWS_REGION',
  'AWS_DEFAULT_REGION', 'AWS_EXECUTION_ENV', 'KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT',
  'POD_NAME', 'POD_NAMESPACE',
]);

const REGEX_PRE_WORDS = new Set([
  'return', 'typeof', 'void', 'delete', 'throw', 'await', 'yield', 'case', 'in', 'instanceof', 'of', 'new', 'else', 'do',
]);
const REGEX_PRE_CHARS = new Set([
  '', '=', '(', ',', ':', '[', '!', '&', '|', '?', ';', '{', '}', '~', '^', '+', '-', '*', '%', '<', '>',
]);

function isNonSecretEnvKey(key) {
  return NON_SECRET_PREFIX_RE.test(key) || NON_SECRET_BOOL_PREFIX_RE.test(key) || NON_SECRET_SUFFIX_RE.test(key);
}

function getGitIgnoredUntrackedSet(securityRoot, relPaths) {
  if (relPaths.length === 0 || !fs.existsSync(path.join(securityRoot, '.git'))) {
    return new Set();
  }
  const gitRels = Array.from(new Set(relPaths.map((p) => normalizePath(p))));
  const ls = spawnSync('git', ['-C', securityRoot, 'ls-files', '-z', '--', ...gitRels], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (ls.error || ls.status !== 0) return new Set();
  const tracked = new Set(String(ls.stdout || '').split('\0').filter(Boolean).map(normalizePath));
  const untracked = gitRels.filter((p) => !tracked.has(p));
  if (untracked.length === 0) return new Set();
  const ci = spawnSync('git', ['-C', securityRoot, 'check-ignore', '--stdin', '-z'], {
    input: `${untracked.join('\0')}\0`,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (ci.error || ci.status !== 0) return new Set();
  return new Set(String(ci.stdout || '').split('\0').filter(Boolean).map(normalizePath));
}

function isSafeRegularFile(filePath, rootReal) {
  try {
    if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) return false;
    if (!fs.statSync(filePath).isFile()) return false;
    return isWithinRoot(fs.realpathSync(filePath), rootReal);
  } catch {
    return false;
  }
}

function isSafeDir(dirPath, rootReal) {
  try {
    if (!fs.existsSync(dirPath) || fs.lstatSync(dirPath).isSymbolicLink()) return false;
    if (!fs.statSync(dirPath).isDirectory()) return false;
    return isWithinRoot(fs.realpathSync(dirPath), rootReal);
  } catch {
    return false;
  }
}

function parseDeclaredEnvKeys(examplePath) {
  const keys = new Set();
  for (const line of splitLines(fs.readFileSync(examplePath, 'utf8'))) {
    const m = line.match(ENV_DECL_RE);
    if (m) keys.add(m[1]);
  }
  return keys;
}

function discoverExampleScopes(dirPath, rootReal, depth, out) {
  if (!isSafeDir(dirPath, rootReal)) return;
  const examplePath = path.join(dirPath, '.env.example');
  if (isSafeRegularFile(examplePath, rootReal)) out.push(path.resolve(dirPath));
  if (depth >= MAX_DISCOVERY_DEPTH) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!DEFAULT_IGNORED_DIRS.has(entry.name) && !TEST_DIR_NAMES.has(entry.name)) {
      discoverExampleScopes(path.join(dirPath, entry.name), rootReal, depth + 1, out);
    }
  }
}

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && quote === '"') {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function compileSegmentGlob(seg) {
  let rx = '^';
  for (const ch of seg) {
    if (ch === '*') rx += '[^/]*';
    else if (ch === '?') rx += '[^/]';
    else rx += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${rx}$`);
}

function compileWorkspaceNegation(pattern) {
  const p = normalizePath(pattern).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!p) return null;
  let rx = '^';
  for (let i = 0; i < p.length; i += 1) {
    if (p.slice(i, i + 3) === '**/' && (i === 0 || p[i - 1] === '/')) {
      rx += '(?:.+/)?';
      i += 2;
    } else if (p.slice(i, i + 2) === '**') {
      rx += '.*';
      i += 1;
    } else if (p[i] === '*') {
      rx += '[^/]*';
    } else if (p[i] === '?') {
      rx += '[^/]';
    } else {
      rx += p[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${rx}$`);
}

function readWorkspacePatterns(normProject, realRoot) {
  const patterns = [];
  const negated = [];
  let defined = false;

  const yamlPath = path.join(normProject, 'pnpm-workspace.yaml');
  if (isSafeRegularFile(yamlPath, realRoot)) {
    let inPackages = false;
    let baseIndent = -1;
    for (const rawLine of splitLines(fs.readFileSync(yamlPath, 'utf8'))) {
      const line = stripYamlComment(rawLine).trimEnd();
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      const trimmed = line.trim();
      if (!inPackages) {
        const pm = trimmed.match(/^packages\s*:\s*(.*)$/);
        if (pm && indent === 0) {
          const rest = pm[1].trim();
          if (rest.startsWith('[') && rest.endsWith(']')) {
            for (const item of rest.slice(1, -1).split(',')) {
              const val = stripOuterQuotes(item.trim());
              if (!val) continue;
              defined = true;
              if (val.startsWith('!')) negated.push(val.slice(1));
              else patterns.push(val);
            }
          } else if (!rest) {
            inPackages = true;
            baseIndent = indent;
          }
        }
        continue;
      }
      if (indent <= baseIndent && !trimmed.startsWith('-')) {
        inPackages = false;
        continue;
      }
      if (trimmed.startsWith('-')) {
        const val = stripOuterQuotes(trimmed.slice(1).trim());
        if (val) {
          defined = true;
          if (val.startsWith('!')) negated.push(val.slice(1));
          else patterns.push(val);
        }
      }
    }
  }

  const pkgPath = path.join(normProject, 'package.json');
  if (isSafeRegularFile(pkgPath, realRoot)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const rawWs = Array.isArray(pkg?.workspaces)
        ? pkg.workspaces
        : (Array.isArray(pkg?.workspaces?.packages) ? pkg.workspaces.packages : null);
      if (rawWs) {
        for (const entry of rawWs) {
          if (typeof entry !== 'string') continue;
          const val = entry.trim();
          if (!val) continue;
          defined = true;
          if (val.startsWith('!')) negated.push(val.slice(1));
          else patterns.push(val);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  return { defined, patterns, negated };
}

function discoverWorkspacePackageDirs(normProject, realRoot, scopeSet) {
  const { defined, patterns, negated } = readWorkspacePatterns(normProject, realRoot);
  if (!defined) {
    return discoverWorkspaceFallbackDirs(normProject, realRoot, scopeSet);
  }
  const negRegexes = negated.map(compileWorkspaceNegation).filter(Boolean);
  const isNegated = (rel) => negRegexes.some((rx) => rx.test(rel));
  const resolved = new Set();

  const walkWildcardSubtree = (dir, depth) => {
    if (depth > MAX_DISCOVERY_DEPTH || !isSafeDir(dir, realRoot)) return;
    const absDir = path.resolve(dir);
    if (absDir !== normProject) {
      const rel = normalizePath(path.relative(normProject, absDir));
      if (rel && !isNegated(rel)) resolved.add(absDir);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (
        DEFAULT_IGNORED_DIRS.has(entry.name)
        || TEST_DIR_NAMES.has(entry.name)
        || CANDIDATE_SRC_DIRS.includes(entry.name)
      ) continue;
      walkWildcardSubtree(path.join(dir, entry.name), depth + 1);
    }
  };

  const walkSegs = (curDir, segs, segIdx, depth) => {
    if (depth > MAX_DISCOVERY_DEPTH + 2 || !isSafeDir(curDir, realRoot)) return;
    if (segIdx === segs.length) {
      const absDir = path.resolve(curDir);
      if (absDir !== normProject) {
        const rel = normalizePath(path.relative(normProject, absDir));
        if (rel && !isNegated(rel)) resolved.add(absDir);
      }
      return;
    }
    const seg = segs[segIdx];
    if (seg === '**') {
      if (segIdx === segs.length - 1) {
        walkWildcardSubtree(curDir, depth);
        return;
      }
      walkSegs(curDir, segs, segIdx + 1, depth);
      for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (
          DEFAULT_IGNORED_DIRS.has(entry.name)
          || TEST_DIR_NAMES.has(entry.name)
          || CANDIDATE_SRC_DIRS.includes(entry.name)
        ) continue;
        walkSegs(path.join(curDir, entry.name), segs, segIdx, depth + 1);
      }
      return;
    }
    if (seg.includes('*') || seg.includes('?')) {
      const rx = compileSegmentGlob(seg);
      for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (DEFAULT_IGNORED_DIRS.has(entry.name) || TEST_DIR_NAMES.has(entry.name)) continue;
        if (rx.test(entry.name)) walkSegs(path.join(curDir, entry.name), segs, segIdx + 1, depth + 1);
      }
      return;
    }
    const nextDir = path.join(curDir, seg);
    if (isSafeDir(nextDir, realRoot)) walkSegs(nextDir, segs, segIdx + 1, depth + 1);
  };

  for (const pat of patterns) {
    const normPat = normalizePath(pat).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normPat || normPat === '.') continue;
    const segs = normPat.split('/').filter(Boolean);
    if (segs.includes('..')) continue;
    walkSegs(normProject, segs, 0, 0);
  }

  return Array.from(resolved).filter((d) => !scopeSet.has(d)).sort();
}

function discoverWorkspaceFallbackDirs(normProject, realRoot, scopeSet) {
  const out = [];
  for (const wsName of WORKSPACE_ROOT_DIRS) {
    const wsRoot = path.join(normProject, wsName);
    if (!isSafeDir(wsRoot, realRoot)) continue;
    for (const d1Entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
      if (d1Entry.isSymbolicLink() || !d1Entry.isDirectory()) continue;
      if (DEFAULT_IGNORED_DIRS.has(d1Entry.name) || TEST_DIR_NAMES.has(d1Entry.name)) continue;
      const d1 = path.resolve(wsRoot, d1Entry.name);
      if (!isSafeDir(d1, realRoot)) continue;
      if (!scopeSet.has(d1)) out.push(d1);
      for (const d2Entry of fs.readdirSync(d1, { withFileTypes: true })) {
        if (d2Entry.isSymbolicLink() || !d2Entry.isDirectory()) continue;
        if (
          DEFAULT_IGNORED_DIRS.has(d2Entry.name)
          || TEST_DIR_NAMES.has(d2Entry.name)
          || CANDIDATE_SRC_DIRS.includes(d2Entry.name)
        ) continue;
        const d2 = path.resolve(d1, d2Entry.name);
        if (isSafeDir(d2, realRoot) && !scopeSet.has(d2)) out.push(d2);
      }
    }
  }
  return out;
}

function discoverEnvDirs(dirPath, rootReal, depth, out) {
  if (!isSafeDir(dirPath, rootReal)) return;
  out.push(path.resolve(dirPath));
  if (depth >= MAX_DISCOVERY_DEPTH) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!DEFAULT_IGNORED_DIRS.has(entry.name) && !TEST_DIR_NAMES.has(entry.name)) {
      discoverEnvDirs(path.join(dirPath, entry.name), rootReal, depth + 1, out);
    }
  }
}

function walkSourceFiles(dirPath, rootReal, scopeSet, out) {
  if (!isSafeDir(dirPath, rootReal)) return;
  if (scopeSet.has(path.resolve(dirPath)) || fs.existsSync(path.join(dirPath, '.env.example'))) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!DEFAULT_IGNORED_DIRS.has(entry.name) && !TEST_DIR_NAMES.has(entry.name)) {
        walkSourceFiles(full, rootReal, scopeSet, out);
      }
    } else if (
      entry.isFile()
      && SRC_EXTS.has(path.extname(entry.name))
      && !TEST_FILE_RE.test(entry.name)
      && isSafeRegularFile(full, rootReal)
    ) {
      out.push(full);
    }
  }
}

function stripJsComments(source) {
  const out = [];
  const tplBraceDepths = [];
  let state = 'code';
  let inRegexClass = false;
  let lastNonWsChar = '';
  let lastWord = '';

  const pushBlank = (ch) => {
    out.push(ch === '\n' || ch === '\r' ? ch : ' ');
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'line-comment') {
      if (ch === '\n') {
        out.push(ch);
        state = 'code';
      } else {
        pushBlank(ch);
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out.push(' ', ' ');
        i += 1;
        state = 'code';
      } else {
        pushBlank(ch);
      }
      continue;
    }

    if (state === 'sq' || state === 'dq') {
      out.push(ch);
      if (ch === '\\' && i + 1 < source.length) {
        out.push(source[i + 1]);
        i += 1;
      } else if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"') || ch === '\n') {
        state = 'code';
        lastNonWsChar = ch;
        lastWord = '';
      }
      continue;
    }

    if (state === 'regex') {
      out.push(ch);
      if (ch === '\\' && i + 1 < source.length) {
        out.push(source[i + 1]);
        i += 1;
      } else if (ch === '[') {
        inRegexClass = true;
      } else if (ch === ']') {
        inRegexClass = false;
      } else if ((ch === '/' && !inRegexClass) || ch === '\n') {
        state = 'code';
        inRegexClass = false;
        lastNonWsChar = '/';
        lastWord = '';
      }
      continue;
    }

    if (state === 'tpl') {
      out.push(ch);
      if (ch === '\\' && i + 1 < source.length) {
        out.push(source[i + 1]);
        i += 1;
      } else if (ch === '$' && next === '{') {
        out.push('{');
        i += 1;
        tplBraceDepths.push(1);
        state = 'code';
        lastNonWsChar = '{';
        lastWord = '';
      } else if (ch === '`') {
        state = 'code';
        lastNonWsChar = '`';
        lastWord = '';
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 1;
      state = 'line-comment';
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 1;
      state = 'block-comment';
      continue;
    }
    if (ch === "'") {
      out.push(ch);
      state = 'sq';
      continue;
    }
    if (ch === '"') {
      out.push(ch);
      state = 'dq';
      continue;
    }
    if (ch === '`') {
      out.push(ch);
      state = 'tpl';
      continue;
    }
    if (ch === '/' && (REGEX_PRE_CHARS.has(lastNonWsChar) || REGEX_PRE_WORDS.has(lastWord))) {
      out.push(ch);
      state = 'regex';
      inRegexClass = false;
      continue;
    }

    if (tplBraceDepths.length > 0) {
      if (ch === '{') {
        tplBraceDepths[tplBraceDepths.length - 1] += 1;
      } else if (ch === '}') {
        tplBraceDepths[tplBraceDepths.length - 1] -= 1;
        if (tplBraceDepths[tplBraceDepths.length - 1] === 0) {
          tplBraceDepths.pop();
          out.push(ch);
          state = 'tpl';
          continue;
        }
      }
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        lastWord = /[A-Za-z0-9_$]/.test(lastNonWsChar) ? `${lastWord}${ch}` : ch;
      } else {
        lastWord = '';
      }
      lastNonWsChar = ch;
    }
  }
  return out.join('');
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineFromOffset(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function splitDestructureSegments(body) {
  const segments = [];
  let quote = '';
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && quote !== "'") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      segments.push({ text: body.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  segments.push({ text: body.slice(start), offset: start });
  return segments;
}

function extractEnvRefs(rawText) {
  const stripped = stripJsComments(rawText);
  const lineStarts = buildLineStarts(stripped);
  const refs = [];

  for (const m of stripped.matchAll(ENV_DOT_REF_RE)) {
    const key = m[1];
    const offset = m.index + m[0].lastIndexOf(key);
    refs.push({ key, line: lineFromOffset(lineStarts, offset), offset });
  }
  for (const m of stripped.matchAll(ENV_BRACKET_REF_RE)) {
    const key = m[2];
    const offset = m.index + m[0].lastIndexOf(key);
    refs.push({ key, line: lineFromOffset(lineStarts, offset), offset });
  }
  for (const m of stripped.matchAll(ENV_DESTRUCTURE_RE)) {
    const body = m[1];
    const bodyStart = m.index + 1;
    for (const seg of splitDestructureSegments(body)) {
      const leadWs = seg.text.length - seg.text.trimStart().length;
      const trimmed = seg.text.trim();
      if (!trimmed || trimmed.startsWith('...')) continue;
      const km = trimmed.match(/^(?:(['"])([A-Z][A-Z0-9_]*)\1(?:\s*[:=]|$)|([A-Z][A-Z0-9_]*)(?=\s*(?:[:,=]|$)))/);
      if (!km) continue;
      const key = km[2] || km[3];
      const offset = bodyStart + seg.offset + leadWs;
      refs.push({ key, line: lineFromOffset(lineStarts, offset), offset });
    }
  }

  refs.sort((a, b) => (a.line - b.line) || (a.offset - b.offset));
  return refs;
}

function stripEnvComment(rawVal) {
  const s = rawVal.trim();
  if (!s) return '';
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    for (let i = 1; i < s.length; i += 1) {
      if (s[i] === '\\' && q === '"') {
        i += 1;
        continue;
      }
      if (s[i] === q) return s.slice(0, i + 1);
    }
    return s;
  }
  const hashIdx = s.search(/(?:^|\s)#/);
  return (hashIdx === -1 ? s : s.slice(0, hashIdx)).trim();
}

function stripOuterQuotes(raw) {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function loadEnvIgnoreMatcher(securityRoot) {
  const raw = readManifest(securityRoot).envIgnoreVars;
  if (!Array.isArray(raw)) return () => false;
  const exact = new Set();
  const prefixes = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s) continue;
    if (s.endsWith('*')) {
      const prefix = s.slice(0, -1);
      if (prefix) prefixes.push(prefix);
    } else {
      exact.add(s);
    }
  }
  return (key) => exact.has(key) || prefixes.some((p) => key.startsWith(p));
}

function loadExtraSrcDirs(securityRoot) {
  const raw = readManifest(securityRoot).srcDirs;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = normalizePath(item.trim()).replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (clean && !path.isAbsolute(clean) && !clean.split('/').includes('..') && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

function loadSecretSafePatterns(securityRoot) {
  const raw = readManifest(securityRoot).secretSafePatterns;
  if (!Array.isArray(raw)) return [];
  const compiled = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue;
    try {
      compiled.push(new RegExp(item.trim()));
    } catch (err) {
      throw new Error(`Invalid regex in .guardrails/manifest.json secretSafePatterns: ${item.trim()} (${err.message})`);
    }
  }
  return compiled;
}

function isPlaintextEnvValue(rawVal, alreadyUnquoted = false, safePatterns = []) {
  const s = alreadyUnquoted ? rawVal.trim() : stripOuterQuotes(stripEnvComment(rawVal));
  if (!s || /^(null|~|true|false|yes|no|none)$/i.test(s)) return false;
  if (PLACEHOLDER_WORD_RE.test(s)) return false;
  if (
    (s.startsWith('<') && s.endsWith('>'))
    || s.startsWith('{cipher}')
    || SAFE_SECRET_WRAPPER_RE.test(s)
    || SAFE_SECRET_SCHEME_RE.test(s)
    || safePatterns.some((rx) => rx.test(s))
  ) {
    return false;
  }
  if (!s.includes('${')) return true;

  const literalParts = [];
  let idx = 0;
  while (idx < s.length) {
    const start = s.indexOf('${', idx);
    if (start === -1) {
      literalParts.push(s.slice(idx));
      break;
    }
    literalParts.push(s.slice(idx, start));
    let depth = 1;
    let pos = start + 2;
    let colonIdx = -1;
    while (pos < s.length && depth > 0) {
      const ch = s[pos];
      if (ch === '$' && s[pos + 1] === '{') {
        depth += 1;
        pos += 2;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) break;
      } else if (ch === ':' && depth === 1 && colonIdx === -1) {
        colonIdx = pos;
      }
      pos += 1;
    }
    if (depth !== 0) return true;
    if (colonIdx !== -1) {
      let afterColon = s.slice(colonIdx + 1, pos);
      if (!afterColon.startsWith('?')) {
        if (/^[-+=]/.test(afterColon)) afterColon = afterColon.slice(1);
        if (isPlaintextEnvValue(stripOuterQuotes(afterColon), true, safePatterns)) return true;
      }
    } else {
      const inner = s.slice(start + 2, pos);
      const dashMatch = inner.match(/^[A-Za-z_][A-Za-z0-9_]*([-+=?])([\s\S]*)$/);
      if (dashMatch && dashMatch[1] !== '?' && isPlaintextEnvValue(stripOuterQuotes(dashMatch[2]), true, safePatterns)) {
        return true;
      }
    }
    idx = pos + 1;
  }

  const cleaned = literalParts
    .join('')
    .replace(/\b(?:Bearer|Basic|Token)\b/gi, '')
    .replace(/[\s:_./,-]+/g, '');
  return Boolean(cleaned);
}

export function scanEnvParity(projectRoot, securityRoot = projectRoot, safePatterns = null) {
  const activeSafePatterns = safePatterns ?? loadSecretSafePatterns(securityRoot);
  const isIgnoredEnvVar = loadEnvIgnoreMatcher(securityRoot);
  const srcDirCandidates = Array.from(new Set([...CANDIDATE_SRC_DIRS, ...loadExtraSrcDirs(securityRoot)]));
  const normProject = path.resolve(projectRoot);
  const realRoot = fs.realpathSync(securityRoot);
  const violations = [];
  let checkedCount = 0;

  const discovered = [];
  discoverExampleScopes(normProject, realRoot, 0, discovered);
  const scopeDirs = Array.from(new Set(discovered)).sort();
  const scopeSet = new Set(scopeDirs);
  const scopeKeys = new Map();
  for (const scopeDir of scopeDirs) {
    scopeKeys.set(scopeDir, parseDeclaredEnvKeys(path.join(scopeDir, '.env.example')));
  }

  const getDeclaredKeys = (targetDir) => {
    const declared = new Set();
    for (const scopeDir of scopeDirs) {
      if (isWithinRoot(targetDir, scopeDir)) {
        for (const k of scopeKeys.get(scopeDir)) declared.add(k);
      }
    }
    return declared;
  };

  const wsPackageDirs = scopeSet.has(normProject)
    ? discoverWorkspacePackageDirs(normProject, realRoot, scopeSet)
    : [];
  const sourceScanDirs = Array.from(new Set([...scopeDirs, ...wsPackageDirs])).sort();
  const scannedSrcFiles = new Set();

  for (const scanDir of sourceScanDirs) {
    const declared = getDeclaredKeys(scanDir);
    const srcFiles = [];
    for (const cand of srcDirCandidates) {
      walkSourceFiles(path.join(scanDir, cand), realRoot, scopeSet, srcFiles);
    }
    srcFiles.sort();
    for (const file of srcFiles) {
      const realFile = fs.realpathSync(file);
      if (scannedSrcFiles.has(realFile)) continue;
      scannedSrcFiles.add(realFile);
      checkedCount += 1;
      const rel = normalizePath(path.relative(securityRoot, file));
      const rawText = fs.readFileSync(file, 'utf8');
      for (const ref of extractEnvRefs(rawText)) {
        if (!STD_RUNTIME_VARS.has(ref.key) && !isIgnoredEnvVar(ref.key) && !declared.has(ref.key)) {
          violations.push({
            ruleId: 'env-missing-example',
            relPath: rel,
            line: ref.line,
            anchor: `env-missing:${ref.key}`,
            message: `Env var '${ref.key}' is missing from .env.example`,
            fix: `Document ${ref.key}= in .env.example (or add to .guardrails/manifest.json#envIgnoreVars if runtime-only)`,
          });
        }
      }
    }
  }

  const envDirs = [];
  discoverEnvDirs(normProject, realRoot, 0, envDirs);
  for (const dir of [...scopeDirs, ...wsPackageDirs]) envDirs.push(dir);
  const uniqueEnvDirs = Array.from(new Set(envDirs)).sort();

  const candidates = [];
  const seenRealEnv = new Set();
  for (const envDir of uniqueEnvDirs) {
    if (!isSafeDir(envDir, realRoot)) continue;
    for (const name of fs.readdirSync(envDir).sort()) {
      if (!name.startsWith('.env') || /\.(example|sample|template)$/i.test(name)) continue;
      const envFile = path.join(envDir, name);
      if (!isSafeRegularFile(envFile, realRoot)) continue;
      const realEnv = fs.realpathSync(envFile);
      if (seenRealEnv.has(realEnv)) continue;
      seenRealEnv.add(realEnv);
      const rel = normalizePath(path.relative(securityRoot, envFile));
      candidates.push({ envFile, rel });
    }
  }

  const ignoredSet = getGitIgnoredUntrackedSet(securityRoot, candidates.map((c) => c.rel));
  for (const { envFile, rel } of candidates) {
    if (ignoredSet.has(rel)) continue;
    checkedCount += 1;
    const lines = splitLines(fs.readFileSync(envFile, 'utf8'));
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(ENV_DECL_RE);
      if (!m) {
        const cleanedLine = stripEnvComment(lines[i]);
        for (const um of cleanedLine.matchAll(URL_CRED_RE)) {
          if (isPlaintextEnvValue(um[1], true, activeSafePatterns)) {
            violations.push({
              ruleId: 'env-url-credential',
              relPath: rel,
              line: i + 1,
              anchor: 'url-cred:<env>',
              message: 'Embedded credentials in URL in .env file',
              fix: 'Replace inline URL password with a placeholder or runtime env var',
            });
            break;
          }
        }
        continue;
      }
      const key = m[1];
      const rawVal = lines[i].slice(lines[i].indexOf('=') + 1);
      const unquoted = stripOuterQuotes(stripEnvComment(rawVal));
      if (!isNonSecretEnvKey(key) && SENSITIVE_ENV_KEY_RE.test(key) && isPlaintextEnvValue(rawVal, false, activeSafePatterns)) {
        violations.push({
          ruleId: 'env-plaintext-secret',
          relPath: rel,
          line: i + 1,
          anchor: `env-key:${key}`,
          message: `Hardcoded value for sensitive env key '${key}'`,
          fix: `Clear plaintext value for ${key} and inject via runtime env`,
        });
        continue;
      }
      for (const um of unquoted.matchAll(URL_CRED_RE)) {
        if (isPlaintextEnvValue(um[1], true, activeSafePatterns)) {
          violations.push({
            ruleId: 'env-url-credential',
            relPath: rel,
            line: i + 1,
            anchor: `url-cred:${key}`,
            message: `Embedded credentials in URL for '${key}'`,
            fix: `Replace inline URL password in '${key}' with a placeholder or env var`,
          });
          break;
        }
      }
    }
  }

  return { violations, checkedCount };
}

function runSelfTest() {
  if (isPlaintextEnvValue('ENC=(abc)') || !isPlaintextEnvValue('plain99')) {
    throw new Error('isPlaintextEnvValue smoke check failed');
  }
  if (!isNonSecretEnvKey('TOKEN_PROVIDER') || isNonSecretEnvKey('PROVIDER_SECRET')) {
    throw new Error('isNonSecretEnvKey smoke check failed');
  }
  if (!parseCliArgs(['--fix'], { allowRunnerFlags: false, allowBaselineFlags: true }).fix) {
    throw new Error('parseCliArgs --fix smoke check failed');
  }
  // guardrails:selftest-full-start
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-env-parity-'));
  try {
    // 1. Non-git repo: missing env var, plaintext secret, numeric secret, URL cred,
    // non-secret metadata exclusion, provider/cookie/column secrets, baseline non-collision
    const basicRepo = path.join(tmpDir, 'basic');
    fs.mkdirSync(path.join(basicRepo, 'src', '__tests__'), { recursive: true });
    fs.writeFileSync(path.join(basicRepo, '.env.example'), 'VITE_URL=https://example.com\n', 'utf8');
    fs.writeFileSync(
      path.join(basicRepo, '.env'),
      [
        'DB_PASSWORD=123456',
        'API_SECRET="super secret 123"',
        'HEADER_API_KEY=X-Custom-Header',
        'MYSQL_ALLOW_EMPTY_PASSWORD=yes',
        'PROVIDER_SECRET=prov_secret_val',
        'COOKIE_SECRET=cookie_secret_val',
        'COLUMN_ENCRYPTION_KEY=col_enc_val',
        'ENC_SECRET="ENC(abcdef)"',
        'ENC_EQ_EMPTY_SECRET="ENC=()"',
        'ENC_EQ_SECRET="ENC=(abc123)"',
        'SM4_SECRET=SM4(deadbeef)',
        'VAULT_SECRET=vault://secret/app',
        'CUSTOM_CORP_SECRET=MYCORP_SEC:prod_01',
        'CIPHER_SECRET={cipher}AQB123',
        'FALLBACK_OK_SECRET=${OPT_SECRET:-}',
        'FALLBACK_PLACEHOLDER_SECRET=${OPT_SECRET:-changeme}',
        'FALLBACK_BAD_SECRET=${OPT_SECRET:-hardcoded123}',
        'DATABASE_URL=postgres://admin:secret99@db.example.com:5432/app',
        'SAFE_DATABASE_URL=postgres://${DB_USER}:${DB_PASS}@db.example.com:5432/app',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(basicRepo, 'src', 'app.ts'),
      [
        '// process.env.COMMENTED_LINE_VAR',
        '/* process.env.COMMENTED_BLOCK_VAR',
        '   process.env.COMMENTED_BLOCK_VAR_2 */',
        'const url = "https://example.com/path"; // process.env.TRAILING_COMMENT_VAR',
        'const re = /https:\\/\\//;',
        'export const a = process.env.API_SECRET + process.env.NODE_ENV;',
        'export const b = process.env?.OPT_CHAIN_VAR;',
        "export const c = process.env['BRACKET_SQ_VAR'];",
        'export const d = process.env["BRACKET_DQ_VAR"];',
        'export const e = import.meta.env.VITE_META_VAR;',
        'const { DESTR_A, DESTR_B: aliasB, DESTR_C = "def" } = process.env;',
        'const { META_DESTR } = import.meta.env;',
      ].join('\n') + '\n',
      'utf8',
    );
    // Test files must be skipped
    fs.writeFileSync(path.join(basicRepo, 'src', 'app.test.ts'), 'export const t = process.env.TEST_FILE_ONLY;\n', 'utf8');
    fs.writeFileSync(path.join(basicRepo, 'src', 'app.spec.tsx'), 'export const s = process.env.SPEC_FILE_ONLY;\n', 'utf8');
    fs.writeFileSync(path.join(basicRepo, 'src', '__tests__', 'helper.ts'), 'export const h = process.env.DIR_TEST_ONLY;\n', 'utf8');

    fs.mkdirSync(path.join(basicRepo, '.guardrails'), { recursive: true });
    fs.writeFileSync(
      path.join(basicRepo, '.guardrails', 'manifest.json'),
      JSON.stringify({ secretSafePatterns: ['^MYCORP_SEC:[A-Za-z0-9_-]+$'] }),
      'utf8',
    );
    const first = scanEnvParity(basicRepo);
    const missingAnchors = new Set(first.violations.filter((v) => v.ruleId === 'env-missing-example').map((v) => v.anchor));
    for (const expected of [
      'env-missing:API_SECRET',
      'env-missing:OPT_CHAIN_VAR',
      'env-missing:BRACKET_SQ_VAR',
      'env-missing:BRACKET_DQ_VAR',
      'env-missing:VITE_META_VAR',
      'env-missing:DESTR_A',
      'env-missing:DESTR_B',
      'env-missing:DESTR_C',
      'env-missing:META_DESTR',
    ]) {
      if (!missingAnchors.has(expected)) {
        throw new Error(`Missing expected env-missing anchor ${expected} in ${Array.from(missingAnchors).join(', ')}`);
      }
    }
    for (const unexpected of [
      'env-missing:COMMENTED_LINE_VAR',
      'env-missing:COMMENTED_BLOCK_VAR',
      'env-missing:COMMENTED_BLOCK_VAR_2',
      'env-missing:TRAILING_COMMENT_VAR',
      'env-missing:aliasB',
      'env-missing:TEST_FILE_ONLY',
      'env-missing:SPEC_FILE_ONLY',
      'env-missing:DIR_TEST_ONLY',
    ]) {
      if (missingAnchors.has(unexpected)) {
        throw new Error(`Unexpected false-positive anchor ${unexpected}`);
      }
    }

    const secretAnchors = new Set(first.violations.filter((v) => v.ruleId === 'env-plaintext-secret').map((v) => v.anchor));
    for (const expected of [
      'env-key:DB_PASSWORD',
      'env-key:API_SECRET',
      'env-key:PROVIDER_SECRET',
      'env-key:COOKIE_SECRET',
      'env-key:COLUMN_ENCRYPTION_KEY',
      'env-key:FALLBACK_BAD_SECRET',
    ]) {
      if (!secretAnchors.has(expected)) {
        throw new Error(`Missing expected secret anchor ${expected} in ${Array.from(secretAnchors).join(', ')}`);
      }
    }
    for (const unexpected of [
      'env-key:HEADER_API_KEY',
      'env-key:MYSQL_ALLOW_EMPTY_PASSWORD',
      'env-key:ENC_SECRET',
      'env-key:ENC_EQ_EMPTY_SECRET',
      'env-key:ENC_EQ_SECRET',
      'env-key:SM4_SECRET',
      'env-key:VAULT_SECRET',
      'env-key:CUSTOM_CORP_SECRET',
      'env-key:CIPHER_SECRET',
      'env-key:FALLBACK_OK_SECRET',
      'env-key:FALLBACK_PLACEHOLDER_SECRET',
    ]) {
      if (secretAnchors.has(unexpected)) {
        throw new Error(`Unexpected secret false-positive ${unexpected}`);
      }
    }
    const urlCreds = first.violations.filter((v) => v.ruleId === 'env-url-credential');
    if (urlCreds.length !== 1 || urlCreds[0].anchor !== 'url-cred:DATABASE_URL') {
      throw new Error(`Expected 1 DATABASE_URL cred violation, got ${JSON.stringify(urlCreds)}`);
    }

    // Verify BaselineRatchet non-collision: 2 keys in same file have distinct fingerprints
    // and replacing key A with brand-new key B yields unbaselined: 1
    const collisionRepo = path.join(tmpDir, 'collision');
    fs.mkdirSync(collisionRepo, { recursive: true });
    fs.writeFileSync(path.join(collisionRepo, '.env'), 'DB_PASSWORD=secret1\nAPI_SECRET=secret2\n', 'utf8');
    const colScan1 = scanEnvParity(collisionRepo);
    if (colScan1.violations.length !== 2) throw new Error(`Expected 2 secret violations, got ${colScan1.violations.length}`);
    const fps = colScan1.violations.map(BaselineRatchet.fingerprint);
    if (fps[0] === fps[1] || fps.some((fp) => fp.includes('<REDACTED>'))) {
      throw new Error(`Baseline fingerprints collided or redacted key name: ${JSON.stringify(fps)}`);
    }
    const colRatchet = new BaselineRatchet(path.join(collisionRepo, 'baselines', 'check-env-parity.baseline.txt'));
    colRatchet.writeBaseline(colScan1.violations);
    if (colRatchet.evaluate(colScan1.violations).unbaselined.length !== 0) {
      throw new Error('Collision baseline evaluation failed');
    }
    fs.writeFileSync(path.join(collisionRepo, '.env'), 'DB_PASSWORD=secret1\nBRAND_NEW_TOKEN=leak_999\n', 'utf8');
    const colScan2 = scanEnvParity(collisionRepo);
    if (colRatchet.evaluate(colScan2.violations).unbaselined.length !== 1) {
      throw new Error('Replacing secret key A with brand-new key B MUST produce 1 unbaselined violation');
    }

    // Multiset ratchet & pruneResolved
    const baselinePath = path.join(basicRepo, 'baselines', 'check-env-parity.baseline.txt');
    const ratchet = new BaselineRatchet(baselinePath);
    ratchet.writeBaseline(first.violations);
    const saved = fs.readFileSync(baselinePath, 'utf8');
    if (saved.includes('super secret 123') || saved.includes('secret99')) {
      throw new Error('Baseline leaked secret value');
    }
    if (ratchet.evaluate(first.violations).unbaselined.length !== 0) throw new Error('Baseline evaluation failed');
    if (ratchet.evaluate([...first.violations, first.violations[0]]).unbaselined.length !== 1) {
      throw new Error('Multiset ratchet missed duplicate violation');
    }
    fs.appendFileSync(path.join(basicRepo, '.env.example'), 'API_SECRET=\n', 'utf8');
    const second = scanEnvParity(basicRepo);
    if (ratchet.pruneResolved(second.violations) !== 1) {
      throw new Error('pruneResolved did not shrink baseline as expected');
    }

    // 2. Real git repo (batched ls-files + check-ignore): skips untracked .env.local, catches .env.staging and tracked .env
    const gitRepo = path.join(tmpDir, 'git-repo');
    fs.mkdirSync(gitRepo, { recursive: true });
    const gitInit = spawnSync('git', ['init'], { cwd: gitRepo, encoding: 'utf8' });
    if (gitInit.status !== 0) throw new Error(`git init failed: ${gitInit.stderr}`);
    fs.writeFileSync(path.join(gitRepo, '.gitignore'), '.env.local\n.env\n', 'utf8');
    fs.writeFileSync(path.join(gitRepo, '.env.local'), 'LOCAL_SECRET=ignored_secret_val\n', 'utf8');
    fs.writeFileSync(path.join(gitRepo, '.env.staging'), 'STAGING_TOKEN=staging_secret_val\n', 'utf8');
    fs.writeFileSync(path.join(gitRepo, '.env'), 'PROD_PASSWORD=tracked_secret_val\n', 'utf8');
    const gitAdd = spawnSync('git', ['add', '-f', '.env'], { cwd: gitRepo, encoding: 'utf8' });
    if (gitAdd.status !== 0) throw new Error(`git add -f .env failed: ${gitAdd.stderr}`);
    const gitScan = scanEnvParity(gitRepo);
    const gitPaths = gitScan.violations.map((v) => v.relPath).sort();
    if (gitPaths.length !== 2 || gitPaths[0] !== '.env' || gitPaths[1] !== '.env.staging') {
      throw new Error(`Expected [.env, .env.staging], got [${gitPaths.join(', ')}]`);
    }

    // Fake .git dir fallback must still scan
    const fakeGitRepo = path.join(tmpDir, 'fake-git');
    fs.mkdirSync(path.join(fakeGitRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(fakeGitRepo, '.env.local'), 'LOCAL_TOKEN=fake_git_secret\n', 'utf8');
    if (scanEnvParity(fakeGitRepo).violations.length !== 1) throw new Error('Fake .git dir skipped .env.local');

    // 3. Monorepo: depth-4 scope, intermediate ancestor inheritance, and root-only workspace fallback
    const monoRepo = path.join(tmpDir, 'mono');
    fs.mkdirSync(path.join(monoRepo, 'apps', 'web', 'pkg', 'src'), { recursive: true });
    fs.mkdirSync(path.join(monoRepo, 'packages', 'grp', 'sub', 'deep', 'src'), { recursive: true });
    fs.mkdirSync(path.join(monoRepo, 'services', 'worker', 'src'), { recursive: true });
    fs.writeFileSync(path.join(monoRepo, '.env.example'), 'ROOT_SHARED=https://api.example.com\n', 'utf8');
    fs.writeFileSync(path.join(monoRepo, 'apps', 'web', '.env.example'), 'WEB_SHARED=web\n', 'utf8');
    fs.writeFileSync(path.join(monoRepo, 'apps', 'web', 'pkg', '.env.example'), 'PKG_LOCAL=pkg\n', 'utf8');
    fs.writeFileSync(
      path.join(monoRepo, 'apps', 'web', 'pkg', 'src', 'index.ts'),
      'export const u = process.env.ROOT_SHARED + process.env.WEB_SHARED + process.env.PKG_LOCAL + process.env.MISSING_PKG;\n',
      'utf8',
    );
    fs.writeFileSync(path.join(monoRepo, 'packages', 'grp', 'sub', 'deep', '.env.example'), 'DEEP_OK=1\n', 'utf8');
    fs.writeFileSync(
      path.join(monoRepo, 'packages', 'grp', 'sub', 'deep', 'src', 'd.ts'),
      'export const d = process.env.DEEP_OK + process.env.DEEP_MISSING;\n',
      'utf8',
    );
    // Root-only workspace package (no .env.example in services/worker)
    fs.writeFileSync(
      path.join(monoRepo, 'services', 'worker', 'src', 'job.ts'),
      'export const w = process.env.ROOT_SHARED + process.env.WORKER_MISSING;\n',
      'utf8',
    );
    const monoScan = scanEnvParity(monoRepo);
    const monoAnchors = monoScan.violations.map((v) => v.anchor).sort();
    const expectedMono = ['env-missing:DEEP_MISSING', 'env-missing:MISSING_PKG', 'env-missing:WORKER_MISSING'];
    if (JSON.stringify(monoAnchors) !== JSON.stringify(expectedMono)) {
      throw new Error(`Monorepo scan mismatch: expected ${JSON.stringify(expectedMono)}, got ${JSON.stringify(monoAnchors)}`);
    }

    // 4. pnpm-workspace.yaml (top-level "frontend" + "apps/*" + negated "!" + no fallback) & package.json#workspaces
    const pnpmRepo = path.join(tmpDir, 'pnpm-ws');
    fs.mkdirSync(path.join(pnpmRepo, 'frontend', 'src'), { recursive: true });
    fs.mkdirSync(path.join(pnpmRepo, 'apps', 'miniprogram', 'src'), { recursive: true });
    fs.mkdirSync(path.join(pnpmRepo, 'packages', 'unlisted', 'src'), { recursive: true });
    fs.writeFileSync(path.join(pnpmRepo, '.env.example'), 'ROOT_API=https://api.example.com\n', 'utf8');
    fs.writeFileSync(
      path.join(pnpmRepo, 'pnpm-workspace.yaml'),
      "packages:\n  - 'frontend'\n  - 'apps/*'\n  - '!apps/ignored'\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(pnpmRepo, 'frontend', 'src', 'main.ts'),
      'export const f = process.env.ROOT_API + process.env.FRONTEND_MISSING;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(pnpmRepo, 'apps', 'miniprogram', 'src', 'app.ts'),
      'export const m = process.env.ROOT_API + process.env.MINI_MISSING;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(pnpmRepo, 'packages', 'unlisted', 'src', 'u.ts'),
      'export const u = process.env.UNLISTED_SHOULD_NOT_FALLBACK;\n',
      'utf8',
    );
    const pnpmAnchors = scanEnvParity(pnpmRepo).violations.map((v) => v.anchor).sort();
    if (JSON.stringify(pnpmAnchors) !== JSON.stringify(['env-missing:FRONTEND_MISSING', 'env-missing:MINI_MISSING'])) {
      throw new Error(`pnpm-workspace scan mismatch: ${JSON.stringify(pnpmAnchors)}`);
    }

    const pkgWsRepo = path.join(tmpDir, 'pkg-ws');
    fs.mkdirSync(path.join(pkgWsRepo, 'client', 'src'), { recursive: true });
    fs.writeFileSync(path.join(pkgWsRepo, '.env.example'), 'BASE=1\n', 'utf8');
    fs.writeFileSync(
      path.join(pkgWsRepo, 'package.json'),
      JSON.stringify({ name: 'ws', workspaces: { packages: ['client/**'] } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pkgWsRepo, 'client', 'src', 'idx.ts'),
      'export const x = process.env.BASE + process.env.CLIENT_MISSING;\n',
      'utf8',
    );
    const pkgWsAnchors = scanEnvParity(pkgWsRepo).violations.map((v) => v.anchor);
    if (JSON.stringify(pkgWsAnchors) !== JSON.stringify(['env-missing:CLIENT_MISSING'])) {
      throw new Error(`package.json#workspaces scan mismatch: ${JSON.stringify(pkgWsAnchors)}`);
    }

    // Verify --fix flag parsing + baseline pruning
    const fixOpts = parseCliArgs(['--fix'], { allowRunnerFlags: false, allowBaselineFlags: true });
    if (!fixOpts.fix) throw new Error('Expected parseCliArgs to accept --fix');
    const fixRatchet = new BaselineRatchet(path.join(tmpDir, 'fix.baseline.txt'));
    const fixScan1 = scanEnvParity(pnpmRepo);
    fixRatchet.writeBaseline(fixScan1.violations);
    fs.appendFileSync(path.join(pnpmRepo, '.env.example'), 'FRONTEND_MISSING=\n', 'utf8');
    const fixScan2 = scanEnvParity(pnpmRepo);
    if (fixRatchet.pruneResolved(fixScan2.violations) !== 1) {
      throw new Error('Expected --fix pruneResolved to remove 1 resolved entry');
    }

    // 5. Empty repo must report checkedCount === 0 (CLI exits 2)
    const emptyRepo = path.join(tmpDir, 'empty');
    fs.mkdirSync(emptyRepo, { recursive: true });
    if (scanEnvParity(emptyRepo).checkedCount !== 0) {
      throw new Error('Expected 0 checkedCount on empty repo');
    }
  } catch (err) {
    console.error(`[FAIL] ${UNIT_NAME}-self-test — ${err.message}`);
    return 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  // guardrails:selftest-full-end
  console.log(`[PASS] ${UNIT_NAME} self-test OK`);
  return 0;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2), { allowRunnerFlags: false, allowBaselineFlags: true });
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(2);
  }
  if (opts.selfTest) process.exit(runSelfTest());

  const guardrailsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const projectRoot = path.resolve(guardrailsDir, '..', '..');
  const securityRoot = findGitRoot(guardrailsDir, projectRoot);
  const ratchet = new BaselineRatchet(path.join(guardrailsDir, 'baselines', `${UNIT_NAME}.baseline.txt`));
  let scanRes;
  try {
    scanRes = scanEnvParity(projectRoot, securityRoot);
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(2);
  }
  const { violations, checkedCount } = scanRes;

  if (opts.updateBaseline) {
    ratchet.writeBaseline(violations);
    console.log(`[PASS] ${UNIT_NAME} baseline updated (${violations.length} entries)`);
    process.exit(0);
  }
  if (opts.pruneResolved || opts.fix) {
    const pruned = ratchet.pruneResolved(violations);
    if (opts.fix && pruned > 0) console.log(`[FIXED] Pruned ${pruned} resolved baseline entry(s)`);
  }
  if (checkedCount === 0 && !opts.pruneResolved && !opts.fix) {
    console.error('[ERROR] check-env-parity matched 0 files (.env.example or .env*)');
    process.exit(2);
  }

  const { unbaselined, baselinedCount } = ratchet.evaluate(violations);
  for (const v of unbaselined) {
    console.log(formatFail(v.ruleId, v.relPath, v.line, v.message, v.fix));
  }
  if (unbaselined.length > 0) process.exit(1);
  console.log(`[PASS] ${UNIT_NAME} (${checkedCount} items checked, ${baselinedCount} baselined)`);
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    let entry = fs.realpathSync(path.resolve(process.argv[1]));
    let self = fs.realpathSync(fileURLToPath(metaUrl));
    if (process.platform === 'win32') {
      entry = entry.toLowerCase();
      self = self.toLowerCase();
    }
    return entry === self;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) main();

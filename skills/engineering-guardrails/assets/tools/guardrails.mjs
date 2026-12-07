#!/usr/bin/env node
/**
 * @guardrails-version 3.1.0
 * Deterministic CLI for engineering-guardrails (`assets/tools/guardrails.mjs`).
 * Runs from the skill directory; never copied into target repositories.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKILL_VERSION = '3.1.0';
const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(TOOL_DIR, '..', '..');
const MANIFEST_REL = '.guardrails/manifest.json';

const DEFAULT_IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'target', 'build', 'dist', 'out', '.gradle', '.venv', 'venv', '__pycache__',
  '.next', '.nuxt', '.turbo', '.tox', '.nox', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'coverage',
  'htmlcov', '.guardrails', '.idea', '.vscode', '.pnpm-store', 'test-results', 'playwright-report',
]);

const SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.java', '.kt', '.go', '.rs', '.cs',
]);

const JAVA_CHECK_FILES = {
  'java-index': { tpl: 'IndexGuardrailTest.java.tpl', out: 'IndexGuardrailTest.java' },
  'java-config': { tpl: 'ConfigSecretGuardrailTest.java.tpl', out: 'ConfigSecretGuardrailTest.java' },
  'java-migration': { tpl: 'MigrationGuardrailTest.java.tpl', out: 'MigrationGuardrailTest.java' },
  'java-arch': { tpl: 'ArchitectureGuardrailTest.java.tpl', out: 'ArchitectureGuardrailTest.java' },
};

const MANAGED_NODE_CHECKS = new Map([
  ['index', { tpl: 'check-index-sync.mjs', rel: 'scripts/guardrails/checks/check-index-sync.mjs' }],
  ['env-parity', { tpl: 'check-env-parity.mjs', rel: 'scripts/guardrails/checks/check-env-parity.mjs' }],
]);

const MANAGED_PY_CHECKS = new Map([
  ['index', { tpl: 'check_index_sync.py', rel: 'scripts/guardrails/checks/check_index_sync.py' }],
  ['python-config', { tpl: 'check_config_and_migrations.py', rel: 'scripts/guardrails/checks/check_config_and_migrations.py' }],
]);

const ALL_MANAGED_CHECK_BASENAMES = new Set([
  'check-index-sync.mjs', 'check-env-parity.mjs', 'check_index_sync.py', 'check_config_and_migrations.py',
]);

const STANDARD_JAVA_FILENAMES = new Set([
  'GuardrailSupport.java', 'IndexGuardrailTest.java', 'ConfigSecretGuardrailTest.java',
  'MigrationGuardrailTest.java', 'ArchitectureGuardrailTest.java', 'RepoGuardrailTest.java',
]);

const SENSITIVE_KEY_RE = new RegExp(
  '^[a-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key'
    + '|private[_-]?key|secret[_-]?key|signing[_-]?key|encrypt(?:ion)?[_-]?key|master[_-]?key)$',
  'i',
);
const NON_SECRET_KEY_RE = new RegExp(
  '(?:^(?:enable|disable|allow|require|use|has|is|max|min|expire|ttl|timeout|header'
    + '|param|query|field|claim|prefix|suffix|type|alg|algorithm|format|mode|strategy'
    + '|encoder|issuer|subject|audience|name|path|file|location|url|uri|endpoint)(?:[-_]|(?=[A-Z]))'
    + '|(?:[-_]|(?<=[a-z0-9])(?=[A-Z]))(?:header|cookie|param|query|prefix|suffix|ttl|timeout'
    + '|expire|expiration|seconds|millis|ms|minutes|hours|days|type|alg|algorithm|format|mode'
    + '|strategy|encoder|issuer|subject|audience|provider|name|path|file|location|uri|url|endpoint'
    + '|enabled|disabled|required|length|size|count)$)',
  'i',
);
const SAFE_SECRET_WRAPPER_RE = /^(?:ENC|DEC|CIPHER|ENCRYPT(?:ED)?|SM4|AES|RSA|KMS|VAULT)\s*=?\s*(?:\([^)\r\n]*\)|\[[^\]\r\n]*\]|\{[^}\r\n]*\})$/i;
const SAFE_SECRET_SCHEME_RE = /^(?:(?:kms|vault|sm|secretsmanager|aws-sm|gcp-sm|azure-kv|nacos|apollo):\/\/|ref\+[a-z0-9_-]+:\/\/|arn:aws:(?:secretsmanager|kms|ssm):)\S+$/i;
const PLACEHOLDER_VALUE_RE = /^(?:null|~|true|false|yes|no|none|changeme|change_me|your_.*|placeholder|example|@[A-Za-z0-9_.-]+@|<[^>\r\n]+>)$/i;
const NON_SECRET_SCHEMES = new Set(['http', 'https', 'jdbc', 'mysql', 'postgres', 'postgresql', 'redis', 'mongodb', 'amqp', 'kafka', 'ws', 'wss']);

const MACHINE_PATH_RE = new RegExp('(?:^|[\\s"\'`(])(?:[A-Za-z]:\\\\|/Users/|/home/)');

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSecretPatterns() {
  return [
    ['Google API key', new RegExp('AIza' + '[0-9A-Za-z_-]{35}')],
    ['Stripe secret key', new RegExp('(?:sk|rk)_' + '(?:live|test)_[0-9A-Za-z]{16,}')],
    ['GitHub token', new RegExp('(?:ghp|gho|ghu|ghs|ghr)_' + '[A-Za-z0-9]{20,}|github_' + 'pat_[A-Za-z0-9_]{20,}')],
    ['AWS key ID', new RegExp('(?:AKIA|ASIA)' + '[0-9A-Z]{16}')],
    ['OpenAI-style key', new RegExp('sk-' + '[A-Za-z0-9_-]{20,}')],
    ['PEM private key header', new RegExp('-----BEGIN ' + '(?:RSA|EC|OPENSSH|DSA|PGP|ENCRYPTED) PRIVATE KEY')],
  ];
}

const normalizePath = (p) => String(p).replaceAll('\\', '/');
const splitLines = (raw) => (raw.length === 0 ? [] : raw.replace(/\r?\n$/, '').split(/\r?\n/));
const sha256 = (text) => crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex');

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isWithinRoot(candidatePath, rootPath) {
  let c = path.resolve(candidatePath);
  let r = path.resolve(rootPath);
  if (process.platform === 'win32') {
    c = c.replace(/^\\\\\?\\/, '').toLowerCase();
    r = r.replace(/^\\\\\?\\/, '').toLowerCase();
  }
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function findGitRoot(startDir, fallbackRoot = startDir) {
  let cur = path.resolve(startDir);
  while (!fs.existsSync(path.join(cur, '.git'))) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(fallbackRoot ?? startDir);
    cur = parent;
  }
  return cur;
}

function runGit(repoRoot, args) {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return { ok: false, stdout: '' };
  const res = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', timeout: 10_000 });
  if (res.error || res.status !== 0) return { ok: false, stdout: '' };
  return { ok: true, stdout: res.stdout || '' };
}

export function validateRenderedOutput(content, relPath = '<output>') {
  const errors = [];
  const lines = splitLines(content);
  for (let i = 0; i < lines.length; i += 1) {
    if (MACHINE_PATH_RE.test(lines[i])) {
      errors.push(`Machine-local absolute path in ${normalizePath(relPath)}:${i + 1}`);
    }
  }
  for (const [label, re] of buildSecretPatterns()) {
    if (re.test(content)) {
      errors.push(`Contiguous secret-like literal (${label}) in ${normalizePath(relPath)}`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join('; '));
  return true;
}

const ANCHOR_START = '<!-- BEGIN engineering-guardrails -->';
const ANCHOR_END = '<!-- END engineering-guardrails -->';
const HOOK_START = '# BEGIN engineering-guardrails';
const HOOK_END = '# END engineering-guardrails';
const ARCHUNIT_PROPERTIES_CONTENT = [
  '# [engineering-guardrails]',
  'freeze.store.default.path=src/test/resources/guardrails-archunit-store',
  'freeze.store.default.allowStoreCreation=false',
  'freeze.store.default.allowStoreUpdate=false',
].join('\n') + '\n';

export function renderCommonTemplate(content, { fullSelfTest = false } = {}) {
  if (fullSelfTest) return content;
  const kept = [];
  let skipping = false;
  for (const line of splitLines(content)) {
    if (/^\s*(?:\/\/|#)\s*guardrails:selftest-full-start\s*$/i.test(line)) {
      skipping = true;
      continue;
    }
    if (/^\s*(?:\/\/|#)\s*guardrails:selftest-full-end\s*$/i.test(line)) {
      skipping = false;
      continue;
    }
    if (!skipping) kept.push(line);
  }
  return `${kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '')}\n`;
}

export function renderJavaTemplate(templateContent, { rootPackage = 'com.example', features = {} } = {}) {
  const featureFlags = {
    feign: Boolean(features.feign),
    dubbo: Boolean(features.dubbo),
    grpc: Boolean(features.grpc),
    'http-exchange': Boolean(features.httpExchange ?? features['http-exchange']),
  };
  const stack = [];
  const kept = [];
  for (const line of splitLines(templateContent)) {
    const startMatch = line.match(/^\s*\/\/\s*guardrails:feature\s+([a-z0-9_-]+)\s*$/i);
    if (startMatch) {
      const name = startMatch[1].toLowerCase();
      stack.push(Object.hasOwn(featureFlags, name) ? featureFlags[name] : true);
      continue;
    }
    if (/^\s*\/\/\s*guardrails:end\s*$/i.test(line)) {
      if (stack.length > 0) stack.pop();
      continue;
    }
    if (stack.every(Boolean)) kept.push(line);
  }
  const collapsed = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
  return collapsed.replaceAll('{{ROOT_PACKAGE}}', rootPackage);
}

function stripOuterQuotes(raw) {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function stripYamlComment(raw) {
  let quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

export function parsePnpmWorkspaceYaml(rawText) {
  const patterns = [];
  let inPackages = false;
  for (const line of splitLines(rawText)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^packages\s*:/i.test(line) && !/^\s/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && !/^\s/.test(line)) break;
    if (inPackages) {
      const m = line.match(/^\s*-\s+(.+)$/);
      if (m) {
        const val = stripOuterQuotes(stripYamlComment(m[1]));
        if (val && !val.startsWith('!')) patterns.push(val);
      }
    }
  }
  return patterns;
}

function expandWorkspacePattern(repoRoot, pattern) {
  const clean = normalizePath(pattern).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean.startsWith('!')) return [];
  const results = [];
  if (clean.endsWith('/**')) {
    const base = clean.slice(0, -3);
    const baseAbs = path.join(repoRoot, base);
    if (fs.existsSync(baseAbs) && fs.statSync(baseAbs).isDirectory()) {
      for (const ent of fs.readdirSync(baseAbs, { withFileTypes: true })) {
        if (!ent.isSymbolicLink() && ent.isDirectory() && !DEFAULT_IGNORED_DIRS.has(ent.name)) {
          results.push(normalizePath(path.join(base, ent.name)));
        }
      }
    }
    return results;
  }
  if (!clean.includes('*')) {
    const abs = path.join(repoRoot, clean);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) results.push(clean);
    return results;
  }
  const segs = clean.split('/').filter(Boolean);
  const walkSegs = (curAbs, idx) => {
    if (idx >= segs.length) {
      const rel = normalizePath(path.relative(repoRoot, curAbs));
      if (rel && rel !== '.') results.push(rel);
      return;
    }
    const seg = segs[idx];
    if (seg === '*' || seg === '**') {
      if (!fs.existsSync(curAbs) || !fs.statSync(curAbs).isDirectory()) return;
      for (const ent of fs.readdirSync(curAbs, { withFileTypes: true })) {
        if (ent.isSymbolicLink() || !ent.isDirectory() || DEFAULT_IGNORED_DIRS.has(ent.name) || ent.name.startsWith('.')) {
          continue;
        }
        walkSegs(path.join(curAbs, ent.name), idx + 1);
      }
    } else {
      const nextAbs = path.join(curAbs, seg);
      if (fs.existsSync(nextAbs) && fs.statSync(nextAbs).isDirectory()) walkSegs(nextAbs, idx + 1);
    }
  };
  walkSegs(repoRoot, 0);
  return results;
}

function parseMavenModules(pomPath, repoRoot, visited = new Set(), depth = 0) {
  if (depth > 5) return [];
  let key;
  try {
    key = fs.realpathSync(pomPath);
  } catch {
    key = path.resolve(pomPath);
  }
  if (visited.has(key)) return [];
  visited.add(key);

  const rawXml = readTextSafe(pomPath);
  if (!rawXml) return [];
  const xml = rawXml.replace(/<!--[\s\S]*?-->/g, '');
  const baseDir = path.dirname(pomPath);
  const out = [];
  for (const modBlock of xml.matchAll(/<modules>([\s\S]*?)<\/modules>/gi)) {
    for (const m of modBlock[1].matchAll(/<module>\s*([^<\s]+)\s*<\/module>/gi)) {
      const abs = path.resolve(baseDir, m[1].trim());
      if (fs.existsSync(abs) && isWithinRoot(abs, repoRoot)) {
        const rel = normalizePath(path.relative(repoRoot, abs));
        if (rel && rel !== '.') out.push(rel);
        const childPom = path.join(abs, 'pom.xml');
        if (fs.existsSync(childPom)) {
          for (const sub of parseMavenModules(childPom, repoRoot, visited, depth + 1)) {
            if (!out.includes(sub)) out.push(sub);
          }
        }
      }
    }
  }
  return out;
}

function parseGradleSettings(settingsPath, repoRoot) {
  const raw = readTextSafe(settingsPath);
  if (!raw) return [];
  const baseDir = path.dirname(settingsPath);
  const out = [];
  for (const m of raw.matchAll(/include\s*\(?([^)\r\n]+)\)?/g)) {
    for (const q of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
      const modRel = q[1].replace(/^:+/, '').replaceAll(':', '/');
      const abs = path.resolve(baseDir, modRel);
      if (modRel && fs.existsSync(abs) && isWithinRoot(abs, repoRoot)) {
        out.push(normalizePath(path.relative(repoRoot, abs)));
      }
    }
  }
  return out;
}

export function discoverWorkspaces(repoRoot) {
  const set = new Set();
  const pnpmWs = path.join(repoRoot, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmWs)) {
    for (const pat of parsePnpmWorkspaceYaml(readTextSafe(pnpmWs))) {
      for (const dir of expandWorkspacePattern(repoRoot, pat)) set.add(dir);
    }
  }
  const rootPkg = readJsonSafe(path.join(repoRoot, 'package.json'));
  const pkgWs = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : (Array.isArray(rootPkg?.workspaces?.packages) ? rootPkg.workspaces.packages : []);
  for (const pat of pkgWs) {
    if (typeof pat === 'string' && !pat.startsWith('!')) {
      for (const dir of expandWorkspacePattern(repoRoot, pat)) set.add(dir);
    }
  }
  const pomCandidates = [path.join(repoRoot, 'pom.xml')];
  const gradleCandidates = [path.join(repoRoot, 'settings.gradle'), path.join(repoRoot, 'settings.gradle.kts')];
  for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (!ent.isSymbolicLink() && ent.isDirectory() && !DEFAULT_IGNORED_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
      pomCandidates.push(path.join(repoRoot, ent.name, 'pom.xml'));
      gradleCandidates.push(path.join(repoRoot, ent.name, 'settings.gradle'));
      gradleCandidates.push(path.join(repoRoot, ent.name, 'settings.gradle.kts'));
    }
  }
  for (const pom of pomCandidates) {
    if (fs.existsSync(pom)) for (const m of parseMavenModules(pom, repoRoot)) set.add(m);
  }
  for (const gs of gradleCandidates) {
    if (fs.existsSync(gs)) for (const m of parseGradleSettings(gs, repoRoot)) set.add(m);
  }
  return Array.from(set).sort();
}

function walkFiles(rootDir, predicate, { maxDepth = 12, includeIgnored = false } = {}) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!includeIgnored && (DEFAULT_IGNORED_DIRS.has(ent.name) || ent.name === '.git')) continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && predicate(full, ent.name)) {
        out.push(full);
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir, 0);
  return out.sort();
}

function detectArchived(repoRoot) {
  const readmeNames = ['README.md', 'README.MD', 'readme.md', 'README.txt', 'README'];
  for (const name of readmeNames) {
    const p = path.join(repoRoot, name);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
    const head = splitLines(readTextSafe(p)).slice(0, 40);
    for (const line of head) {
      if (/!\[[^\]]*\]\([^)]*\b(archived|deprecated|read-only|frozen)\b[^)]*\)/i.test(line)) return true;
      if (/^#{1,3}\s+.*\b(archived|deprecated|read-only|frozen)\b/i.test(line)) return true;
      if (/^\s*(?:status|状态)\s*[:：]\s*.*\b(archived|deprecated|read-only|frozen|已归档|已废弃|只读|冻结)\b/i.test(line)) {
        return true;
      }
      if (/^>\s*(?:\*\*)?(?:note|warning|important|notice|archived|deprecated|read-only|frozen)(?:\*\*)?[:：]?\s*.*\b(?:this\s+(?:repo|repository|project)\s+is\s+|已)(?:archived|deprecated|read-only|frozen|归档|废弃|只读|冻结)\b/i.test(line)) {
        return true;
      }
    }
  }
  return false;
}

function detectStaleMonths(repoRoot) {
  const res = runGit(repoRoot, ['log', '-n', '30', '--format=%at%x09%an%x09%ae']);
  if (!res.ok || !res.stdout.trim()) return null;
  const botRe = /\[bot\]|^dependabot|^renovate|^github-actions|actions@github\.com|\bbot$/i;
  let chosenTs = null;
  let fallbackTs = null;
  for (const line of splitLines(res.stdout)) {
    const [tsStr, author = '', email = ''] = line.split('\t');
    const ts = Number(tsStr);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (fallbackTs === null) fallbackTs = ts;
    if (!botRe.test(author.trim()) && !botRe.test(email.trim())) {
      chosenTs = ts;
      break;
    }
  }
  const ts = chosenTs ?? fallbackTs;
  if (ts === null) return null;
  const months = (Date.now() - ts * 1000) / (1000 * 60 * 60 * 24 * 30.4375);
  return Math.max(0, Math.round(months * 10) / 10);
}

function detectJavaRootPackage(moduleAbs, buildText) {
  const mainJava = path.join(moduleAbs, 'src', 'main', 'java');
  const javaFiles = walkFiles(mainJava, (p) => p.endsWith('.java'));
  let appPkg = null;
  const pkgs = [];
  for (const jf of javaFiles) {
    const content = readTextSafe(jf);
    const pm = content.match(/^\s*package\s+([a-zA-Z0-9_.]+)\s*;/m);
    if (!pm) continue;
    const pkg = pm[1];
    pkgs.push(pkg);
    if (path.basename(jf).endsWith('Application.java')
      || /@(?:[a-z0-9_.]+\.)?SpringBootApplication\b/.test(content)) {
      if (!appPkg || pkg.length < appPkg.length) appPkg = pkg;
    }
  }
  if (appPkg) return appPkg;
  if (pkgs.length > 0) {
    const splitPkgs = pkgs.map((p) => p.split('.'));
    let prefix = splitPkgs[0];
    for (const parts of splitPkgs.slice(1)) {
      let i = 0;
      while (i < prefix.length && i < parts.length && prefix[i] === parts[i]) i += 1;
      prefix = prefix.slice(0, i);
    }
    if (prefix.length >= 2) return prefix.join('.');
    return pkgs.sort((a, b) => a.length - b.length)[0];
  }
  const pomNoParent = buildText.replace(/<parent>[\s\S]*?<\/parent>/gi, '');
  const gm = pomNoParent.match(/<groupId>\s*([a-zA-Z0-9_.-]+)\s*<\/groupId>/i)
    || buildText.match(/^\s*group\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/m);
  return gm ? gm[1].replaceAll('-', '_') : 'com.example';
}

function commonPackagePrefix(pkgList) {
  const clean = pkgList.filter((p) => typeof p === 'string' && p.includes('.'));
  if (clean.length === 0) return null;
  let prefix = clean[0].split('.');
  for (const pkg of clean.slice(1)) {
    const parts = pkg.split('.');
    let i = 0;
    while (i < prefix.length && i < parts.length && prefix[i] === parts[i]) i += 1;
    prefix = prefix.slice(0, i);
  }
  return prefix.length >= 2 ? prefix.join('.') : null;
}

function detectJavaStack(repoRoot, workspaces) {
  const candidateDirs = ['.'];
  for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (!ent.isSymbolicLink() && ent.isDirectory() && !DEFAULT_IGNORED_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
      candidateDirs.push(ent.name);
    }
  }
  for (const ws of workspaces) {
    if (!candidateDirs.includes(ws)) candidateDirs.push(ws);
  }
  const rootBuildText = [
    'pom.xml', 'build.gradle', 'build.gradle.kts',
    path.join('gradle', 'libs.versions.toml'),
  ]
    .map((f) => readTextSafe(path.join(repoRoot, f)))
    .filter(Boolean)
    .join('\n');
  const modules = [];
  for (const relDir of candidateDirs) {
    const absDir = path.resolve(repoRoot, relDir);
    const pom = path.join(absDir, 'pom.xml');
    const gGroovy = path.join(absDir, 'build.gradle');
    const gKts = path.join(absDir, 'build.gradle.kts');
    let buildFile = null;
    let buildTool = null;
    if (fs.existsSync(pom)) {
      buildFile = pom;
      buildTool = 'maven';
    } else if (fs.existsSync(gKts)) {
      buildFile = gKts;
      buildTool = 'gradle';
    } else if (fs.existsSync(gGroovy)) {
      buildFile = gGroovy;
      buildTool = 'gradle';
    }
    if (!buildFile) continue;
    const buildText = readTextSafe(buildFile);
    const modCatalog = readTextSafe(path.join(absDir, 'gradle', 'libs.versions.toml'));
    const isParentPom = buildTool === 'maven' && /<packaging>\s*pom\s*<\/packaging>/i.test(buildText);
    const hasJavaSrc = fs.existsSync(path.join(absDir, 'src', 'main', 'java'))
      || fs.existsSync(path.join(absDir, 'src', 'test', 'java'));
    if (isParentPom && !hasJavaSrc) continue;

    const mainJavaFiles = walkFiles(path.join(absDir, 'src', 'main', 'java'), (p) => p.endsWith('.java'));
    const testJavaFiles = walkFiles(path.join(absDir, 'src', 'test', 'java'), (p) => p.endsWith('.java'));
    const allMainSrc = mainJavaFiles.map((f) => readTextSafe(f)).join('\n');
    const allTestSrc = testJavaFiles.map((f) => readTextSafe(f)).join('\n');
    const resDir = path.join(absDir, 'src', 'main', 'resources');
    const combinedBuild = `${buildText}\n${modCatalog}\n${rootBuildText}`;

    const ownArchunit = /archunit/i.test(buildText) || /com\.tngtech\.archunit/.test(allTestSrc);
    const ownFlyway = /flyway-core|flywaydb/i.test(buildText) || fs.existsSync(path.join(resDir, 'db', 'migration'));
    const ownLiquibase = /liquibase-core|liquibase/i.test(buildText) || fs.existsSync(path.join(resDir, 'db', 'changelog'));
    const hasAppEntry = /spring-boot-maven-plugin|org\.springframework\.boot/i.test(buildText)
      || mainJavaFiles.some((f) => path.basename(f).endsWith('Application.java'))
      || /@(?:[a-z0-9_.]+\.)?SpringBootApplication\b/.test(allMainSrc);
    const hasGuardrailTests = testJavaFiles.some((f) => /GuardrailTest\.java$/i.test(path.basename(f)));

    const features = {
      feign: /openfeign|FeignClient/i.test(combinedBuild) || /@FeignClient\b|org\.springframework\.cloud\.openfeign/.test(allMainSrc),
      dubbo: /org\.apache\.dubbo|com\.alibaba\.dubbo/i.test(combinedBuild) || /@(?:DubboService|DubboReference)\b|org\.apache\.dubbo|com\.alibaba\.dubbo/.test(allMainSrc),
      grpc: /net\.devh|io\.grpc|grpc-spring-boot/i.test(combinedBuild) || /@GrpcService\b|BlockingStub\b|io\.grpc/.test(allMainSrc),
      httpExchange: /@(?:Http|Get|Post|Put|Delete|Patch)Exchange\b|HttpServiceProxyFactory|org\.springframework\.web\.service\.annotation/.test(allMainSrc),
      flyway: /flyway-core|flywaydb/i.test(combinedBuild) || fs.existsSync(path.join(resDir, 'db', 'migration')),
      liquibase: /liquibase-core|liquibase/i.test(combinedBuild) || fs.existsSync(path.join(resDir, 'db', 'changelog')),
      archunit: /archunit/i.test(combinedBuild) || /com\.tngtech\.archunit/.test(allTestSrc),
      junit5: /junit-jupiter|spring-boot-starter-test/i.test(combinedBuild) || /org\.junit\.jupiter/.test(allTestSrc),
      junit4: (/junit:junit/i.test(combinedBuild) && !/junit-vintage/.test(combinedBuild)) || /\bimport\s+org\.junit\.Test\b/.test(allTestSrc),
    };
    const score = (hasAppEntry ? 100 : 0)
      + (ownArchunit ? 50 : 0)
      + (hasGuardrailTests ? 40 : 0)
      + ((ownFlyway || ownLiquibase) ? 15 : 0)
      + Math.min(30, mainJavaFiles.length);
    modules.push({
      moduleDir: normalizePath(relDir),
      buildTool,
      rootPackage: detectJavaRootPackage(absDir, buildText),
      features,
      score,
      hasAppEntry,
      mainJavaCount: mainJavaFiles.length,
    });
  }
  if (modules.length === 0) {
    return {
      detected: false,
      moduleDir: null,
      buildTool: null,
      rootPackage: null,
      appModules: [],
      features: {
        feign: false, dubbo: false, grpc: false, httpExchange: false,
        flyway: false, liquibase: false, archunit: false, junit5: false, junit4: false,
      },
      modules: [],
    };
  }
  const ranked = [...modules].sort((a, b) => (b.score - a.score) || a.moduleDir.localeCompare(b.moduleDir));
  const primary = ranked[0];
  const aggregatedFeatures = { ...primary.features };
  for (const key of ['feign', 'dubbo', 'grpc', 'httpExchange', 'flyway', 'liquibase']) {
    aggregatedFeatures[key] = modules.some((m) => m.features[key]);
  }
  const srcPkgs = modules.filter((m) => m.mainJavaCount > 0).map((m) => m.rootPackage);
  const sharedRootPackage = commonPackagePrefix(srcPkgs) || primary.rootPackage;
  return {
    detected: true,
    moduleDir: primary.moduleDir,
    buildTool: primary.buildTool,
    rootPackage: sharedRootPackage,
    appModules: modules.filter((m) => m.hasAppEntry).map((m) => m.moduleDir),
    features: aggregatedFeatures,
    modules: modules.map(({ score: _score, hasAppEntry: _app, mainJavaCount: _cnt, ...rest }) => rest),
  };
}

function detectGenericConfigFiles(repoRoot) {
  const out = [];
  const cfgNames = new Set(['config', 'settings', 'configs']);
  const testNames = new Set(['tests', 'test', '__tests__']);
  const isCfg = (n) => /\.(?:ya?ml|toml|ini|cfg)$/i.test(n) && !/\.(?:example|sample|template)(?:\.[a-z0-9]+)?$/i.test(n);
  const walkTree = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRS.has(ent.name) && !testNames.has(ent.name)) walkTree(full);
      } else if (ent.isFile() && isCfg(ent.name)) {
        out.push(full);
      }
    }
  };
  const walkRoots = (dir, depth) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (depth === 0 && ent.isFile() && isCfg(ent.name)) {
        out.push(full);
      } else if (ent.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(ent.name) || testNames.has(ent.name)) continue;
        if (cfgNames.has(ent.name)) walkTree(full);
        else if (depth < 3) walkRoots(full, depth + 1);
      }
    }
  };
  if (fs.existsSync(repoRoot)) walkRoots(repoRoot, 0);
  return Array.from(new Set(out)).sort();
}

function detectOtherEcosystems(repoRoot) {
  const ecosystems = [];
  const nativeHints = [];
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    ecosystems.push('go');
    nativeHints.push('go vet ./... (or golangci-lint run)');
  }
  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    ecosystems.push('rust');
    nativeHints.push('cargo clippy --all-targets -- -D warnings');
  }
  const hasDotnet = fs.readdirSync(repoRoot).some((n) => /\.(?:sln|csproj)$/i.test(n));
  if (hasDotnet) {
    ecosystems.push('dotnet');
    nativeHints.push('dotnet build /warnaserror');
  }
  return { detected: ecosystems.length > 0, ecosystems, nativeHints };
}

function detectStacks(repoRoot, workspaces) {
  const rootFiles = [];
  const checkDirs = ['.', ...workspaces];
  for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (!ent.isSymbolicLink() && ent.isDirectory() && !DEFAULT_IGNORED_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
      if (!checkDirs.includes(ent.name)) checkDirs.push(ent.name);
    }
  }
  const nodeFiles = [];
  const pyFiles = [];
  let alembic = false;
  let django = false;

  for (const d of checkDirs) {
    const abs = path.resolve(repoRoot, d);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) continue;
    for (const f of ['package.json', 'pnpm-workspace.yaml', 'tsconfig.json']) {
      if (fs.existsSync(path.join(abs, f))) nodeFiles.push(normalizePath(path.join(d === '.' ? '' : d, f)));
    }
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (/^(?:pyproject\.toml|requirements.*\.txt|setup\.py|alembic\.ini|manage\.py)$/i.test(ent.name)) {
        pyFiles.push(normalizePath(path.join(d === '.' ? '' : d, ent.name)));
        if (ent.name.toLowerCase() === 'alembic.ini') alembic = true;
        if (ent.name.toLowerCase() === 'manage.py') django = true;
      }
    }
    if (d === '.' && fs.existsSync(path.join(abs, 'package.json'))) rootFiles.push('package.json');
  }
  const rootPkg = readJsonSafe(path.join(repoRoot, 'package.json'));
  const pkgMgr = rootPkg?.packageManager
    || (fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml')) ? 'pnpm'
      : fs.existsSync(path.join(repoRoot, 'yarn.lock')) ? 'yarn'
        : fs.existsSync(path.join(repoRoot, 'package-lock.json')) ? 'npm' : null);

  const envExamples = walkFiles(repoRoot, (p, n) => /^\.env\.(?:example|sample|template)$/i.test(n), { maxDepth: 4 });
  const envRuntime = walkFiles(
    repoRoot,
    (p, n) => n.startsWith('.env') && !/\.(?:example|sample|template)$/i.test(n),
    { maxDepth: 4 },
  );
  const envRels = envRuntime.map((f) => normalizePath(path.relative(repoRoot, f)));
  const ignoredEnv = getGitIgnoredUntracked(repoRoot, envRels);
  const activeRuntimeEnvCount = envRels.filter((r) => !ignoredEnv.has(r)).length;
  const hasEnvFiles = envExamples.length > 0 || activeRuntimeEnvCount > 0;
  const genericCfgFiles = detectGenericConfigFiles(repoRoot);
  const hasConfigOrMigrations = alembic || django || activeRuntimeEnvCount > 0 || genericCfgFiles.length > 0;

  return {
    node: { detected: nodeFiles.length > 0, packageManager: pkgMgr, files: Array.from(new Set(nodeFiles)).sort(), hasEnvFiles },
    python: { detected: pyFiles.length > 0, files: Array.from(new Set(pyFiles)).sort(), alembic, django, hasConfigOrMigrations },
    java: detectJavaStack(repoRoot, workspaces),
    other: detectOtherEcosystems(repoRoot),
  };
}

function detectCiFiles(repoRoot) {
  const out = [];
  const ciDir = path.join(repoRoot, '.github', 'workflows');
  if (fs.existsSync(ciDir)) {
    for (const f of fs.readdirSync(ciDir).filter((n) => /\.ya?ml$/i.test(n)).sort()) {
      out.push(`.github/workflows/${f}`);
    }
  }
  for (const rel of [
    '.gitlab-ci.yml', 'Jenkinsfile', '.circleci/config.yml',
    '.azure-pipelines.yml', 'azure-pipelines.yml', '.cnb.yml', '.woodpecker.yml',
  ]) {
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) out.push(rel);
  }
  return Array.from(new Set(out)).sort();
}

function detectCiRunsExistingTests(repoRoot, ciFiles) {
  for (const cf of ciFiles) {
    const txt = readTextSafe(path.join(repoRoot, cf));
    for (const rawLine of splitLines(txt)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      if (/\bmvn(?:w)?\b[^\r\n]*(?:\btest\b|\bverify\b|\bpackage\b)/i.test(line)
        && !/-DskipTests\b|-Dmaven\.test\.skip=true\b/i.test(line)) {
        return true;
      }
      if (/\b(?:\.\/)?gradlew?\b[^\r\n]*\btest\b/i.test(line) && !/-x\s+test\b/i.test(line)) return true;
      if (/\bpytest\b|\bpython(?:\d+(?:\.\d+)?)?\s+-m\s+(?:pytest|unittest)\b/i.test(line)) return true;
      if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/i.test(line)) return true;
    }
  }
  return false;
}

function getGitIgnoredUntracked(repoRoot, relPaths) {
  if (relPaths.length === 0 || !fs.existsSync(path.join(repoRoot, '.git'))) return new Set();
  const ls = spawnSync('git', ['-C', repoRoot, 'ls-files', '-z', '--', ...relPaths], { encoding: 'utf8', timeout: 10_000 });
  if (ls.error || ls.status !== 0) return new Set();
  const tracked = new Set(String(ls.stdout || '').split('\0').filter(Boolean).map(normalizePath));
  const untracked = relPaths.filter((p) => !tracked.has(p));
  if (untracked.length === 0) return new Set();
  const ci = spawnSync('git', ['-C', repoRoot, 'check-ignore', '--stdin', '-z'], {
    input: `${untracked.join('\0')}\0`,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (ci.error || ci.status !== 0) return new Set();
  return new Set(String(ci.stdout || '').split('\0').filter(Boolean).map(normalizePath));
}

function classifySecretShape(rawVal) {
  const s = stripOuterQuotes(rawVal);
  if (!s || PLACEHOLDER_VALUE_RE.test(s) || /^\$\{[^}]+\}$/.test(s)) return null;
  if (s.startsWith('{cipher}')) return { kind: 'recognized', marker: '{cipher}...' };
  if (SAFE_SECRET_WRAPPER_RE.test(s)) {
    const wm = s.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*(=?)\s*([(\[{])/);
    if (wm) {
      const close = wm[3] === '(' ? ')' : (wm[3] === '[' ? ']' : '}');
      return { kind: 'recognized', marker: `${wm[1].toUpperCase()}${wm[2]}${wm[3]}...${close}` };
    }
    return { kind: 'recognized', marker: 'ENC(...)' };
  }
  if (SAFE_SECRET_SCHEME_RE.test(s)) {
    const sm = s.match(/^([a-z0-9+_-]+:\/\/|arn:aws:[a-z0-9-]+:)/i);
    return { kind: 'recognized', marker: `${sm ? sm[1].toLowerCase() : 'kms://'}...` };
  }
  const wrapMatch = s.match(/^([A-Za-z][A-Za-z0-9_-]{1,24})\s*(=?)\s*(\([^)\r\n]*\)|\[[^\]\r\n]*\]|\{[^}\r\n]*\})$/);
  if (wrapMatch) {
    const [, prefix, eq, inner] = wrapMatch;
    if (eq === '=' || /^[A-Z][A-Z0-9_-]{1,24}$/.test(prefix)
      || /(?:enc|dec|sec|cipher|crypt|kms|vault|sm4|aes|rsa|key|tok)/i.test(prefix)) {
      const open = inner[0];
      const close = inner[inner.length - 1];
      const shape = `${prefix}${eq}${open}...${close}`;
      const suggestedPattern = `^${escapeRegExp(prefix)}\\s*${eq ? '=\\s*' : ''}${escapeRegExp(open)}[^${escapeRegExp(close)}\\r\\n]*${escapeRegExp(close)}$`;
      return { kind: 'custom', shape, suggestedPattern, minCount: 1 };
    }
  }
  const schemeMatch = s.match(/^([a-z][a-z0-9+.-]{1,24}):\/\/\S+$/i);
  if (schemeMatch && !NON_SECRET_SCHEMES.has(schemeMatch[1].toLowerCase())) {
    const scheme = schemeMatch[1].toLowerCase();
    return { kind: 'custom', shape: `${scheme}://...`, suggestedPattern: `^${escapeRegExp(scheme)}://\\S+$`, minCount: 1 };
  }
  const delimMatch = s.match(/^(@@|##|%%)[^\r\n]+\1$/);
  if (delimMatch) {
    const d = delimMatch[1];
    return { kind: 'custom', shape: `${d}...${d}`, suggestedPattern: `^${escapeRegExp(d)}[^\\r\\n]+${escapeRegExp(d)}$`, minCount: 1 };
  }
  const upperColon = s.match(/^([A-Z][A-Z0-9_]{2,24}):[A-Za-z0-9_./:-]+$/);
  if (upperColon) {
    const prefix = upperColon[1];
    return { kind: 'custom', shape: `${prefix}:...`, suggestedPattern: `^${escapeRegExp(prefix)}:[A-Za-z0-9_./:-]+$`, minCount: 2 };
  }
  const lowerColon = s.match(/^(enc|sec|cipher|crypt|kms|secret|vault|sm4|aes):[A-Za-z0-9_./+=-]+$/);
  if (lowerColon) {
    const prefix = lowerColon[1];
    return { kind: 'custom', shape: `${prefix}:...`, suggestedPattern: `^${escapeRegExp(prefix)}:[A-Za-z0-9_./+=-]+$`, minCount: 1 };
  }
  return null;
}

function detectSecretConventions(repoRoot, existingSecretSafePatterns = []) {
  const compiledSafe = [];
  for (const pat of existingSecretSafePatterns || []) {
    if (typeof pat === 'string' && pat.trim()) {
      try { compiledSafe.push(new RegExp(pat.trim())); } catch { /* ignore */ }
    }
  }
  const tools = new Set();
  for (const bf of walkFiles(repoRoot, (p, n) => n === 'pom.xml' || /^build\.gradle/i.test(n), { maxDepth: 3 })) {
    const txt = readTextSafe(bf);
    for (const [label, rx] of [
      ['jasypt', /jasypt/i],
      ['spring-cloud-vault', /spring-cloud-vault|vault-core/i],
      ['aws-secretsmanager', /secretsmanager|aws-secretsmanager/i],
      ['alibaba-kms', /alibaba.*kms|kms-client|aliyun-sdk-kms/i],
      ['nacos', /nacos/i],
      ['apollo', /apollo-client|ctrip.*apollo/i],
      ['spring-cloud-config', /spring-cloud-config/i],
    ]) {
      if (rx.test(txt)) tools.add(label);
    }
  }
  const recognized = new Set();
  const customMap = new Map();
  const recordEntry = (leafKey, rawVal) => {
    if (!leafKey || NON_SECRET_KEY_RE.test(leafKey) || !SENSITIVE_KEY_RE.test(leafKey)) return;
    const unquoted = stripOuterQuotes(rawVal);
    if (compiledSafe.some((rx) => rx.test(unquoted))) return;
    const cls = classifySecretShape(unquoted);
    if (!cls) return;
    if (cls.kind === 'recognized') recognized.add(cls.marker);
    else {
      const cur = customMap.get(cls.shape) || { shape: cls.shape, count: 0, suggestedPattern: cls.suggestedPattern, minCount: cls.minCount };
      cur.count += 1;
      customMap.set(cls.shape, cur);
    }
  };

  const scanYamlLines = (rawLines) => {
    const stack = [];
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed === '---' || trimmed.startsWith('--- ')) { stack.length = 0; continue; }
      const indent = rawLine.length - rawLine.trimStart().length;
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
      const cleaned = stripYamlComment(trimmed);
      const colon = cleaned.search(/:\s*(?:$|\S)/);
      if (colon <= 0) continue;
      const key = stripOuterQuotes(cleaned.slice(0, colon).replace(/^-\s+/, '').trim());
      const parentKey = stack.length > 0 ? stack[stack.length - 1].key : '';
      const val = cleaned.slice(colon + 1).trim();
      if (!val) { stack.push({ indent, key }); continue; }
      if (key.toLowerCase() === 'decrypt' && /^true$/i.test(val)) tools.add('config-decrypt');
      const effectiveKey = /^(?:value|raw|text)$/i.test(key) && parentKey ? parentKey : key;
      recordEntry(effectiveKey, val);
    }
  };

  const javaCfgFiles = walkFiles(
    repoRoot,
    (p, n) => normalizePath(p).includes('/src/main/resources/')
      && /^(?:application|bootstrap).*\.(?:ya?ml|properties)$/i.test(n)
      && !/\.(?:example|sample|template)\./i.test(n),
    { maxDepth: 10 },
  );
  for (const cfg of javaCfgFiles) {
    const lines = splitLines(readTextSafe(cfg));
    if (cfg.endsWith('.properties')) {
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
        const eq = trimmed.search(/[=:]/);
        if (eq > 0) {
          const k = trimmed.slice(0, eq).trim();
          const leaf = k.includes('.') ? k.slice(k.lastIndexOf('.') + 1) : k;
          const v = trimmed.slice(eq + 1).trim();
          if (k.toLowerCase().endsWith('decrypt') && /^true$/i.test(v)) tools.add('config-decrypt');
          recordEntry(leaf, v);
        }
      }
    } else {
      scanYamlLines(lines);
    }
  }

  for (const cfg of detectGenericConfigFiles(repoRoot)) {
    const lower = cfg.toLowerCase();
    const lines = splitLines(readTextSafe(cfg));
    if (lower.endsWith('.yml') || lower.endsWith('.yaml')) {
      scanYamlLines(lines);
    } else {
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) continue;
        const cleaned = stripYamlComment(trimmed);
        const eq = cleaned.search(/[=:]/);
        if (eq > 0) {
          const k = stripOuterQuotes(cleaned.slice(0, eq).trim());
          const leaf = k.includes('.') ? k.slice(k.lastIndexOf('.') + 1) : k;
          const v = cleaned.slice(eq + 1).trim();
          recordEntry(leaf, v);
        }
      }
    }
  }

  const envFiles = walkFiles(
    repoRoot,
    (p, n) => n.startsWith('.env') && !/\.(?:example|sample|template)$/i.test(n),
    { maxDepth: 4 },
  );
  const envRels = envFiles.map((f) => normalizePath(path.relative(repoRoot, f)));
  const ignoredEnv = getGitIgnoredUntracked(repoRoot, envRels);
  for (const ef of envFiles) {
    const rel = normalizePath(path.relative(repoRoot, ef));
    if (ignoredEnv.has(rel)) continue;
    for (const line of splitLines(readTextSafe(ef))) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=(.*)$/);
      if (m) recordEntry(m[1], stripYamlComment(m[2]));
    }
  }

  const customWrappers = Array.from(customMap.values())
    .filter((c) => c.count >= c.minCount)
    .sort((a, b) => a.shape.localeCompare(b.shape))
    .map(({ shape, count, suggestedPattern }) => ({ shape, count, suggestedPattern }));
  const recognizedMarkers = Array.from(recognized).sort();
  const toolList = Array.from(tools).sort();
  return {
    detected: toolList.length > 0 || recognizedMarkers.length > 0 || customWrappers.length > 0,
    tools: toolList,
    recognizedMarkers,
    customWrappers,
  };
}

function detectExistingTools(repoRoot, rootPkg, ciFiles, manifest = null) {
  const scriptsDir = path.join(repoRoot, 'scripts');
  const docsCheckFiles = [];
  let markerPrefix = null;
  let checksLinks = false;
  let checksCounters = false;
  const versionSyncFiles = [];

  if (fs.existsSync(scriptsDir)) {
    for (const ent of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const rel = normalizePath(path.join('scripts', ent.name));
      if (/sync-version/i.test(ent.name)) versionSyncFiles.push(rel);
      if (/^(?:.*check.*|.*docs.*)\.(?:mjs|js|cjs|py)$/i.test(ent.name)) {
        const txt = readTextSafe(path.join(scriptsDir, ent.name));
        const isDocsFile = /docs/i.test(ent.name) || /checkLinks|checkDocsIndex|DOCS-CHECK/i.test(txt);
        if (isDocsFile && /docs|markdown|links|checkLinks|checkCounts|DOCS-CHECK/i.test(txt)) {
          docsCheckFiles.push(rel);
          if (/checkLinks|相对.*链接|markdown.*link/i.test(txt)) checksLinks = true;
          if (/checkCounts|counter/i.test(txt)) checksCounters = true;
          const mm = txt.match(/<!--\s*([A-Z][A-Z0-9_-]*):\s*[^>]+-->/);
          if (mm && mm[1] !== 'GUARDRAIL') markerPrefix = mm[1];
        }
      }
    }
  }
  const pkgScripts = rootPkg?.scripts || {};
  let docsScriptKey = null;
  let versionScriptKey = null;
  for (const [k, v] of Object.entries(pkgScripts)) {
    if (typeof v !== 'string') continue;
    if (!docsScriptKey && /docs.*check|check.*docs/i.test(k)) docsScriptKey = k;
    if (/sync-version/i.test(v) || /version.*sync|sync.*version/i.test(k)) {
      versionScriptKey = k;
      const vm = v.match(/(scripts\/sync-version[^\s]+)/);
      if (vm && !versionSyncFiles.includes(vm[1])) versionSyncFiles.push(vm[1]);
    }
  }

  const eslintFiles = walkFiles(
    repoRoot,
    (p, name) => /^(?:eslint\.config\.|\.eslintrc)/i.test(name) && /no-restricted-imports/.test(readTextSafe(p)),
  ).map((p) => normalizePath(path.relative(repoRoot, p)));

  const secretTools = [];
  if (fs.existsSync(path.join(repoRoot, '.gitleaks.toml'))) secretTools.push('.gitleaks.toml');
  const preCommit = readTextSafe(path.join(repoRoot, '.pre-commit-config.yaml'));
  for (const tool of ['gitleaks', 'detect-secrets', 'trufflehog']) {
    if (preCommit.includes(tool)) secretTools.push(`.pre-commit-config.yaml:${tool}`);
  }

  for (const cf of ciFiles) {
    const txt = readTextSafe(path.join(repoRoot, cf));
    for (const tool of ['gitleaks', 'detect-secrets', 'trufflehog']) {
      if (new RegExp(`\\b${tool}\\b`, 'i').test(txt)) secretTools.push(`${cf}:${tool}`);
    }
  }
  const secretManagement = detectSecretConventions(repoRoot, manifest?.secretSafePatterns || []);

  const javaStaticTools = new Set();
  for (const p of walkFiles(repoRoot, (f, n) => n === 'pom.xml' || /^build\.gradle/i.test(n), { maxDepth: 2 })) {
    const txt = readTextSafe(p);
    for (const t of ['checkstyle', 'spotbugs', 'spotless', 'pmd', 'sonarqube']) {
      if (new RegExp(t, 'i').test(txt)) javaStaticTools.add(t);
    }
  }

  const boundaryTests = walkFiles(
    repoRoot,
    (p, n) => /(?:Boundary|moduleBoundary|Architecture).*Test\.|(?:Boundary|moduleBoundary)\.test\./i.test(n)
      && n !== 'ArchitectureGuardrailTest.java',
  ).map((p) => normalizePath(path.relative(repoRoot, p)));

  return {
    docsCheck: {
      detected: docsCheckFiles.length > 0 || docsScriptKey !== null,
      files: docsCheckFiles,
      scriptKey: docsScriptKey,
      markerPrefix,
      checksLinks,
      checksCounters,
    },
    versionSync: {
      detected: versionSyncFiles.length > 0 || versionScriptKey !== null,
      files: versionSyncFiles,
      scriptKey: versionScriptKey,
    },
    eslintRestrictedImports: { detected: eslintFiles.length > 0, files: eslintFiles },
    secretScanners: { detected: secretTools.length > 0, tools: secretTools },
    secretManagement,
    javaStaticTools: { detected: javaStaticTools.size > 0, tools: Array.from(javaStaticTools).sort() },
    boundaryTests: { detected: boundaryTests.length > 0, files: boundaryTests },
  };
}

function detectGuardrailsAndIntegration(repoRoot, rootPkg, ciFiles) {
  const manifestAbs = path.join(repoRoot, MANIFEST_REL);
  const manifest = readJsonSafe(manifestAbs);

  const legacyFiles = [];
  const sgDir = path.join(repoRoot, 'scripts', 'guardrails');
  if (fs.existsSync(sgDir)) {
    for (const f of walkFiles(sgDir, () => true, { includeIgnored: true })) {
      legacyFiles.push(normalizePath(path.relative(repoRoot, f)));
    }
  }
  const extraMatches = walkFiles(repoRoot, (p, n) => {
    const norm = normalizePath(path.relative(repoRoot, p));
    if (norm.startsWith('scripts/guardrails/')) return false;
    return /GuardrailTest\.java$/i.test(n)
      || /^guardrails-.*\.txt$/i.test(n)
      || n === 'archunit.properties'
      || norm.includes('/guardrails-archunit-store/')
      || norm === 'docs/ai-context/engineering-index.md';
  });
  for (const f of extraMatches) legacyFiles.push(normalizePath(path.relative(repoRoot, f)));
  legacyFiles.sort();

  let guardrailsState = 'none';
  if (manifest && typeof manifest.skillVersion === 'string' && manifest.skillVersion.startsWith('3.')) {
    guardrailsState = 'v3';
  } else if (legacyFiles.length > 0) {
    guardrailsState = 'legacy';
  }

  const agentsPath = path.join(repoRoot, 'AGENTS.md');
  const agentsExists = fs.existsSync(agentsPath);
  const agentsText = agentsExists ? readTextSafe(agentsPath) : '';
  const agentsLanguage = agentsExists ? (/[\u4e00-\u9fff]/.test(agentsText) ? 'zh' : 'en') : null;
  const agentsIntegrated = agentsExists
    && /guardrails:check|check-runner|check_runner|engineering-index\.md|BEGIN engineering-guardrails/i.test(agentsText);
  const agentsHasVerifyTable = agentsExists
    && /^\|.+\|\s*\r?\n\|[\s:-]+\|/m.test(agentsText)
    && /(?:verify|check|test|验证|测试|门禁)/i.test(agentsText);

  const ciIntegrated = ciFiles.some((cf) => /check-runner|check_runner|guardrails/i.test(readTextSafe(path.join(repoRoot, cf))));
  const ciRunsExistingTests = detectCiRunsExistingTests(repoRoot, ciFiles);
  const scripts = rootPkg?.scripts || {};
  const packageScriptKey = Object.hasOwn(scripts, 'guardrails:check')
    ? 'guardrails:check'
    : (Object.hasOwn(scripts, 'guardrails') ? 'guardrails' : null);

  return {
    manifest,
    guardrailsState,
    legacyFiles,
    integration: {
      agentsFile: agentsExists ? 'AGENTS.md' : null,
      agentsLanguage,
      agentsIntegrated,
      agentsHasVerifyTable,
      ciFiles,
      ciIntegrated,
      ciRunsExistingTests,
      packageScriptKey,
    },
  };
}

function buildLocalVerifyCommand(doctor, runnerStack) {
  if (runnerStack === 'node') return 'node scripts/guardrails/check-runner.mjs --enforce';
  if (runnerStack === 'python') return 'python -B scripts/guardrails/check_runner.py --enforce';
  if (runnerStack === 'java' && doctor.stacks.java.detected) {
    const mod = doctor.stacks.java.moduleDir || '.';
    if (doctor.stacks.java.buildTool === 'gradle') {
      return mod === '.'
        ? './gradlew test --tests "*.guardrails.*" -Dguardrails.mode=enforce'
        : `./gradlew :${mod.replaceAll('/', ':')}:test --tests "*.guardrails.*" -Dguardrails.mode=enforce`;
    }
    return mod === '.'
      ? 'mvn test -Dtest=*GuardrailTest -Dguardrails.mode=enforce'
      : `mvn -pl ${mod} -am test -Dtest=*GuardrailTest -DfailIfNoTests=false -Dguardrails.mode=enforce`;
  }
  return null;
}

function computeStackPlan(doctor, { runnerStack, channel, tier, explicitTier = false }) {
  const { stacks, existingTools, legacyFiles = [] } = doctor;
  const enabled = [];
  const skipped = {};
  const optInReason = 'local channel (opt-in via --enable or --tier full)';

  if (runnerStack === 'node') {
    enabled.push('index');
    const hasEnvTargets = Boolean(stacks.node.hasEnvFiles)
      || legacyFiles.some((f) => /checks\/check-env-parity\.mjs$/i.test(f));
    if (tier === 'full') {
      if (hasEnvTargets) enabled.push('env-parity');
      else skipped['env-parity'] = 'no .env* or .env.example files detected (opt-in via --enable env-parity)';
    } else {
      skipped['env-parity'] = 'lite tier';
    }
  } else if (runnerStack === 'python') {
    enabled.push('index');
    const hasPyTargets = Boolean(stacks.python.hasConfigOrMigrations)
      || legacyFiles.some((f) => /checks\/check_config_and_migrations\.py$/i.test(f));
    if (tier === 'full') {
      if (hasPyTargets) enabled.push('python-config');
      else skipped['python-config'] = 'no config, .env*, or migration files detected (opt-in via --enable python-config)';
    } else {
      skipped['python-config'] = 'lite tier';
    }
  }

  if (existingTools.versionSync.detected) {
    const owner = existingTools.versionSync.files[0] || existingTools.versionSync.scriptKey || 'versionSync';
    skipped['contract-version'] = `covered by ${owner}`;
  }

  if (stacks.java.detected) {
    if (runnerStack === 'node' || runnerStack === 'python') {
      skipped['java-index'] = 'covered by root runner index check';
    } else {
      enabled.push('java-index');
    }
    const canArch = Boolean(stacks.java.features.archunit || stacks.java.features.junit5);
    if (tier === 'full') {
      enabled.push('java-config');
      if (stacks.java.features.flyway && (channel !== 'local' || explicitTier)) {
        enabled.push('java-migration');
      } else {
        skipped['java-migration'] = stacks.java.features.flyway ? optInReason : 'flyway not detected';
      }
      if (canArch) enabled.push('java-arch');
      else skipped['java-arch'] = 'archunit/junit5 not detected';
    } else {
      skipped['java-config'] = 'lite tier';
      skipped['java-migration'] = 'lite tier';
      if (channel === 'local' && canArch) enabled.push('java-arch');
      else skipped['java-arch'] = canArch ? 'lite tier' : 'archunit/junit5 not detected';
    }
  }
  return { enabled, skipped };
}

function buildRecommendation(doctor, existingManifest = null) {
  const { stacks, existingTools, guardrailsState, integration, legacyFiles, activeSourceFiles, archived, staleMonths, dirtyFiles } = doctor;
  const repoRoot = path.resolve(doctor.repoRoot);
  const rootEntries = fs.existsSync(repoRoot) ? fs.readdirSync(repoRoot) : [];
  const hasRootNode = fs.existsSync(path.join(repoRoot, 'package.json'))
    || fs.existsSync(path.join(repoRoot, 'pnpm-workspace.yaml'));
  const hasRootPython = fs.existsSync(path.join(repoRoot, 'pyproject.toml'))
    || fs.existsSync(path.join(repoRoot, 'setup.py'))
    || fs.existsSync(path.join(repoRoot, 'manage.py'))
    || rootEntries.some((n) => /^requirements.*\.txt$/i.test(n));
  const hasRootJava = fs.existsSync(path.join(repoRoot, 'pom.xml'))
    || fs.existsSync(path.join(repoRoot, 'build.gradle'))
    || fs.existsSync(path.join(repoRoot, 'build.gradle.kts'))
    || fs.existsSync(path.join(repoRoot, 'settings.gradle'))
    || fs.existsSync(path.join(repoRoot, 'settings.gradle.kts'));

  let runnerStack = 'none';
  if (hasRootNode) runnerStack = 'node';
  else if (hasRootPython) runnerStack = 'python';
  else if (hasRootJava) runnerStack = 'java';
  else if (stacks.node.detected) runnerStack = 'node';
  else if (stacks.python.detected) runnerStack = 'python';
  else if (stacks.java.detected) runnerStack = 'java';
  else if (stacks.other?.detected || activeSourceFiles > 0) runnerStack = 'node';

  let channel = 'local';
  if (guardrailsState === 'v3' && ['local', 'existing-test', 'ci'].includes(existingManifest?.channel)) {
    channel = existingManifest.channel;
  } else if (guardrailsState === 'legacy' || integration.ciIntegrated) {
    channel = 'ci';
  } else if (integration.ciFiles.length > 0 && integration.ciRunsExistingTests) {
    channel = 'existing-test';
  }

  const matureBoundaries = existingTools.secretScanners.detected
    && (existingTools.javaStaticTools.detected || existingTools.eslintRestrictedImports.detected)
    && existingTools.boundaryTests.detected;
  const hasLegacyFull = legacyFiles.some((f) => /env-parity|RepoGuardrailTest|ConfigSecret|MigrationGuardrail|ArchitectureGuardrail|check_config/i.test(f));

  const tier = (!hasLegacyFull && (activeSourceFiles < 30 || (matureBoundaries && !stacks.java.features.flyway)))
    ? 'lite'
    : 'full';
  const mode = (guardrailsState === 'v3' || guardrailsState === 'legacy')
    ? 'enforce'
    : (activeSourceFiles >= 10 || integration.agentsFile !== null || integration.ciFiles.length > 0 || staleMonths !== null)
      ? 'warn'
      : 'enforce';

  const { enabled, skipped } = computeStackPlan(doctor, { runnerStack, channel, tier });

  const conflicts = [];
  const legacyJavaIndex = legacyFiles.filter((f) => /(?:RepoGuardrailTest|IndexGuardrailTest)\.java$/i.test(f));
  if ((runnerStack === 'node' || runnerStack === 'python') && legacyJavaIndex.length > 0) {
    conflicts.push({
      code: 'DUPLICATE_INDEX_CHECK',
      message: 'Java RepoGuardrailTest/IndexGuardrailTest duplicates root check-index-sync index check',
      files: legacyJavaIndex,
    });
  }
  const legacyRepoTests = legacyFiles.filter((f) => /RepoGuardrailTest\.java$/i.test(f));
  if (legacyRepoTests.length > 0) {
    conflicts.push({
      code: 'LEGACY_MONOLITH_JAVA_TEST',
      message: 'Legacy RepoGuardrailTest.java should be replaced by modular GuardrailSupport + ConfigSecret/Migration tests',
      files: legacyRepoTests,
    });
  }
  const indexCandidates = ['docs/ai-context/engineering-index.md', 'scripts/guardrails/engineering-index.md'];
  const existingIndex = indexCandidates.find((rel) => fs.existsSync(path.join(doctor.repoRoot, rel)));
  if (existingTools.docsCheck.detected && existingIndex) {
    const idxText = readTextSafe(path.join(doctor.repoRoot, existingIndex));
    if (/<!--\s*GUARDRAIL:\s*(?!golden-path=)[a-zA-Z0-9_-]+=\d+\s*-->/.test(idxText)) {
      const prefix = existingTools.docsCheck.markerPrefix || 'docsCheck';
      conflicts.push({
        code: 'COUNTER_OVERLAP',
        message: `${existingIndex} uses GUARDRAIL counters while docsCheck uses ${prefix} counters; keep manifest counters: {}`,
        files: [existingIndex, ...existingTools.docsCheck.files],
      });
    }
  }
  if (existingTools.docsCheck.detected && existingTools.docsCheck.checksLinks) {
    conflicts.push({
      code: 'DOCS_LINK_OVERLAP',
      message: 'docsCheck already verifies Markdown links; keep engineering-index focused on Golden Paths + non-overlapping links',
      files: existingTools.docsCheck.files,
    });
  }
  const localPathHits = [];
  for (const rel of [existingIndex, integration.agentsFile].filter(Boolean)) {
    const lines = splitLines(readTextSafe(path.join(doctor.repoRoot, rel)));
    const badLines = [];
    lines.forEach((l, i) => { if (MACHINE_PATH_RE.test(l)) badLines.push(i + 1); });
    if (badLines.length > 0) localPathHits.push(`${rel}:${badLines.join(',')}`);
  }
  if (localPathHits.length > 0) {
    conflicts.push({
      code: 'MACHINE_LOCAL_PATH',
      message: 'Machine-local absolute path found in docs/AGENTS.md; remove before commit',
      files: localPathHits,
    });
  }

  const effectiveEnabledForConflicts = (guardrailsState === 'v3' && Array.isArray(existingManifest?.enabled))
    ? existingManifest.enabled
    : enabled;
  const customWrappers = existingTools.secretManagement?.customWrappers || [];
  if (customWrappers.length > 0 && ['java-config', 'env-parity', 'python-config'].some((id) => effectiveEnabledForConflicts.includes(id))) {
    conflicts.push({
      code: 'CUSTOM_SECRET_FORMAT_DETECTED',
      message: `Detected custom secret marker(s): ${customWrappers.map((w) => w.shape).join(', ')}; configure secretSafePatterns or --disable secret check`,
      files: customWrappers.map((w) => `${w.shape} -> ${w.suggestedPattern}`),
    });
  }
  if (effectiveEnabledForConflicts.includes('java-arch') && !stacks.java.features.archunit) {
    conflicts.push({
      code: 'ARCHUNIT_DEP_MISSING',
      message: 'archunit-junit5 test dependency not detected; add com.tngtech.archunit:archunit-junit5:1.4.1 (test scope) or pass --disable java-arch',
      files: [],
    });
  }
  if ((stacks.java.appModules || []).length > 1) {
    conflicts.push({
      code: 'MULTI_APP_JAVA_REPO',
      message: `Multiple Spring Boot app modules detected (${stacks.java.appModules.join(', ')}); primary selected: ${stacks.java.moduleDir}`,
      files: stacks.java.appModules,
    });
  }

  let stateClassification = 3;
  if (archived || (!stacks.node.detected && !stacks.python.detected && !stacks.java.detected && !stacks.other?.detected && activeSourceFiles === 0)) {
    stateClassification = 1;
  } else if (
    dirtyFiles.length > 0
    || guardrailsState === 'legacy'
    || integration.agentsFile !== null
    || (staleMonths !== null && staleMonths > 12)
    || conflicts.some((c) => ['CUSTOM_SECRET_FORMAT_DETECTED', 'ARCHUNIT_DEP_MISSING', 'MULTI_APP_JAVA_REPO'].includes(c.code))
  ) {
    stateClassification = 2;
  }

  return {
    runnerStack,
    channel,
    tier,
    mode,
    enabled,
    skipped,
    localVerifyCommand: buildLocalVerifyCommand(doctor, runnerStack),
    counters: {},
    conflicts,
    stateClassification,
  };
}

export function runDoctor(targetRepo = '.') {
  const absTarget = path.resolve(targetRepo || '.');
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isDirectory()) {
    throw new Error(`Target repository directory does not exist: ${normalizePath(absTarget)}`);
  }
  const repoRoot = findGitRoot(absTarget, absTarget);
  const statusRes = runGit(repoRoot, ['status', '--porcelain']);
  const dirtyFiles = statusRes.ok ? statusRes.stdout.replace(/\r?\n$/, '').split(/\r?\n/).filter(Boolean) : [];
  const archived = detectArchived(repoRoot);
  const staleMonths = detectStaleMonths(repoRoot);
  const workspaces = discoverWorkspaces(repoRoot);
  const stacks = detectStacks(repoRoot, workspaces);
  const rootPkg = readJsonSafe(path.join(repoRoot, 'package.json'));
  const ciFiles = detectCiFiles(repoRoot);
  const manifestPreview = readJsonSafe(path.join(repoRoot, MANIFEST_REL));
  const existingTools = detectExistingTools(repoRoot, rootPkg, ciFiles, manifestPreview);
  const activeSourceFiles = walkFiles(repoRoot, (p) => SOURCE_EXTS.has(path.extname(p).toLowerCase())).length;
  const { manifest, guardrailsState, legacyFiles, integration } = detectGuardrailsAndIntegration(
    repoRoot, rootPkg, ciFiles,
  );

  const doctor = {
    skillVersion: SKILL_VERSION,
    repoRoot: normalizePath(repoRoot),
    dirtyFiles,
    archived,
    staleMonths,
    activeSourceFiles,
    stacks,
    workspaces,
    existingTools,
    guardrailsState,
    legacyFiles,
    integration,
    manifestPresent: Boolean(manifest),
  };
  doctor.recommendation = buildRecommendation(doctor, manifest);
  return doctor;
}

function collectOwnedFiles(repoRoot, doctor, existingManifest) {
  const owned = new Set(Array.isArray(existingManifest?.owned) ? existingManifest.owned.filter((rel) => fs.existsSync(path.join(repoRoot, rel))) : []);
  const addIfExists = (rel) => {
    const n = normalizePath(rel);
    if (fs.existsSync(path.join(repoRoot, n))) owned.add(n);
  };
  for (const rel of ['docs/ai-context/engineering-index.md', 'scripts/guardrails/engineering-index.md']) addIfExists(rel);

  const baselinesDir = path.join(repoRoot, 'scripts', 'guardrails', 'baselines');
  for (const f of walkFiles(baselinesDir, () => true, { includeIgnored: true })) {
    owned.add(normalizePath(path.relative(repoRoot, f)));
  }
  const checksDir = path.join(repoRoot, 'scripts', 'guardrails', 'checks');
  if (fs.existsSync(checksDir)) {
    for (const f of walkFiles(checksDir, () => true, { includeIgnored: true })) {
      const base = path.basename(f);
      if (!ALL_MANAGED_CHECK_BASENAMES.has(base) || /^check[-_]project[-_]/i.test(base)) {
        owned.add(normalizePath(path.relative(repoRoot, f)));
      }
    }
  }
  const sgDir = path.join(repoRoot, 'scripts', 'guardrails');
  if (fs.existsSync(sgDir)) {
    for (const ent of fs.readdirSync(sgDir, { withFileTypes: true })) {
      if (ent.isFile() && /^check[-_]project[-_]/i.test(ent.name)) owned.add(normalizePath(path.join('scripts/guardrails', ent.name)));
    }
  }
  const javaMods = doctor.stacks.java.modules?.length ? doctor.stacks.java.modules : (doctor.stacks.java.moduleDir ? [{ moduleDir: doctor.stacks.java.moduleDir }] : []);
  for (const mod of javaMods) {
    const modAbs = path.resolve(repoRoot, mod.moduleDir || '.');
    const resDir = path.join(modAbs, 'src', 'test', 'resources');
    for (const f of walkFiles(resDir, (p, n) => /^guardrails-.*\.txt$/i.test(n) || n === 'archunit.properties' || normalizePath(p).includes('/guardrails-archunit-store/'))) {
      owned.add(normalizePath(path.relative(repoRoot, f)));
    }
    const testJavaDir = path.join(modAbs, 'src', 'test', 'java');
    for (const f of walkFiles(testJavaDir, (p, n) => /GuardrailTest\.java$/i.test(n) && !STANDARD_JAVA_FILENAMES.has(n))) {
      owned.add(normalizePath(path.relative(repoRoot, f)));
    }
  }
  return Array.from(owned).sort();
}

function resolveEnabledAndSkipped(baseRec, doctor, { tier, channel, runner, enable = [], disable = [] }) {
  const runnerStack = (runner && runner !== 'auto') ? runner : baseRec.runnerStack;
  const effectiveChannel = channel || baseRec.channel;
  const effectiveTier = tier || baseRec.tier;
  let { enabled, skipped } = computeStackPlan(doctor, {
    runnerStack,
    channel: effectiveChannel,
    tier: effectiveTier,
    explicitTier: Boolean(tier),
  });
  for (const id of enable) {
    if (!enabled.includes(id)) enabled.push(id);
    delete skipped[id];
  }
  for (const id of disable) {
    enabled = enabled.filter((x) => x !== id);
    skipped[id] = 'disabled via --disable';
  }
  return { runnerStack, channel: effectiveChannel, tier: effectiveTier, enabled: Array.from(new Set(enabled)), skipped };
}

function buildDesiredManagedFiles(doctor, plan) {
  const files = new Map();
  const fullSelfTest = Boolean(plan.fullSelfTest);
  const addCommon = (tplName, relOut) => {
    const raw = readTextSafe(path.join(SKILL_ROOT, 'assets', 'common', tplName));
    if (!raw) throw new Error(`Missing common template: ${tplName}`);
    const content = renderCommonTemplate(raw, { fullSelfTest });
    validateRenderedOutput(content, relOut);
    files.set(relOut, content);
  };
  if (plan.runnerStack === 'node') {
    addCommon('check-runner.mjs', 'scripts/guardrails/check-runner.mjs');
    for (const [id, info] of MANAGED_NODE_CHECKS) {
      if (plan.enabled.includes(id)) addCommon(info.tpl, info.rel);
    }
  } else if (plan.runnerStack === 'python') {
    addCommon('check_runner.py', 'scripts/guardrails/check_runner.py');
    for (const [id, info] of MANAGED_PY_CHECKS) {
      if (plan.enabled.includes(id)) addCommon(info.tpl, info.rel);
    }
  }
  const javaEnabled = plan.enabled.filter((id) => Object.hasOwn(JAVA_CHECK_FILES, id));
  if (doctor.stacks.java.detected && javaEnabled.length > 0) {
    const pkgPath = doctor.stacks.java.rootPackage.replaceAll('.', '/');
    const modPrefix = doctor.stacks.java.moduleDir === '.' ? '' : doctor.stacks.java.moduleDir;
    const baseDir = normalizePath(path.posix.join(modPrefix, 'src/test/java', pkgPath, 'guardrails'));
    const renderOpts = { rootPackage: doctor.stacks.java.rootPackage, features: doctor.stacks.java.features };
    const renderJava = (tplName, outName) => {
      const tpl = readTextSafe(path.join(SKILL_ROOT, 'assets', 'java-microservice', tplName));
      if (!tpl) throw new Error(`Missing Java template: ${tplName}`);
      const rendered = renderJavaTemplate(tpl, renderOpts);
      const relOut = normalizePath(path.posix.join(baseDir, outName));
      validateRenderedOutput(rendered, relOut);
      files.set(relOut, rendered);
    };
    renderJava('GuardrailSupport.java.tpl', 'GuardrailSupport.java');
    for (const id of javaEnabled) {
      renderJava(JAVA_CHECK_FILES[id].tpl, JAVA_CHECK_FILES[id].out);
    }
  }
  return files;
}

function diskMatchesHash(filePath, expectedSha) {
  try {
    return sha256(fs.readFileSync(filePath, 'utf8')) === expectedSha;
  } catch {
    return false;
  }
}

function removeEmptyDirsUpward(startDir, stopDir) {
  let cur = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  while (cur !== stop && isWithinRoot(cur, stop)) {
    try {
      if (fs.existsSync(cur) && fs.readdirSync(cur).length === 0) {
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } else break;
    } catch {
      break;
    }
  }
}

function applyActions(repoRoot, actions, dryRun) {
  for (const act of actions) {
    console.log(`[${act.type}] ${act.relPath}${act.note ? ` (${act.note})` : ''}`);
    if (dryRun) continue;
    const abs = path.join(repoRoot, act.relPath);
    if (act.type === 'CREATE' || act.type === 'UPDATE') {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, act.content, 'utf8');
      if (act.mode && process.platform !== 'win32') fs.chmodSync(abs, act.mode);
    } else if (act.type === 'DELETE') {
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        if (!normalizePath(act.relPath).startsWith('.git/')) {
          removeEmptyDirsUpward(path.dirname(abs), repoRoot);
        }
      }
    }
  }
}

function ensureArchunitPropertiesAction(repoRoot, doctor, plan, owned, actions) {
  if (!doctor.stacks.java.detected || !plan.enabled.includes('java-arch')) return;
  const modPrefix = doctor.stacks.java.moduleDir === '.' ? '' : doctor.stacks.java.moduleDir;
  const relPath = normalizePath(path.posix.join(modPrefix, 'src/test/resources/archunit.properties'));
  if (!fs.existsSync(path.join(repoRoot, relPath))) {
    actions.push({
      type: 'CREATE',
      relPath,
      content: ARCHUNIT_PROPERTIES_CONTENT,
      note: 'owned; toggle allowStoreCreation/Update=true once to freeze',
    });
    if (!owned.includes(relPath)) owned.push(relPath);
    owned.sort();
  }
}

function buildAnchorBlock(lang, verifyCmd, nativeHints = []) {
  const hintLine = nativeHints.length > 0
    ? (lang === 'zh'
      ? `- 生态静态检查：\`${nativeHints.join('` / `')}\`\n`
      : `- Ecosystem static checks: \`${nativeHints.join('` / `')}\`\n`)
    : '';
  if (lang === 'zh') {
    return `${ANCHOR_START}\n`
      + '## 工程护栏（engineering-guardrails）\n'
      + '- 结构性改动前先读 `docs/ai-context/engineering-index.md`（Golden Path 与架构禁忌）。\n'
      + (verifyCmd ? `- 改动后运行本地强验：\`${verifyCmd}\`\n` : '')
      + hintLine
      + ANCHOR_END;
  }
  return `${ANCHOR_START}\n`
    + '## Engineering Guardrails\n'
    + '- Read `docs/ai-context/engineering-index.md` (Golden Paths & boundaries) before structural edits.\n'
    + (verifyCmd ? `- Run local verification after edits: \`${verifyCmd}\`\n` : '')
    + hintLine
    + ANCHOR_END;
}

function upsertMarkedBlock(existingText, startMarker, endMarker, block) {
  const escStart = escapeRegExp(startMarker);
  const escEnd = escapeRegExp(endMarker);
  const blockRe = new RegExp(`${escStart}[\\s\\S]*?${escEnd}`);
  if (blockRe.test(existingText)) {
    return existingText.replace(blockRe, block);
  }
  const sep = existingText.trim().length > 0 ? (existingText.endsWith('\n') ? '\n' : '\n\n') : '';
  return `${existingText}${sep}${block}\n`;
}

function stripMarkedBlock(existingText, startMarker, endMarker) {
  const escStart = escapeRegExp(startMarker);
  const escEnd = escapeRegExp(endMarker);
  const blockRe = new RegExp(`\\r?\\n?${escStart}[\\s\\S]*?${escEnd}\\r?\\n?`, 'g');
  return existingText.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
}

function buildAnchorActions(repoRoot, doctor, plan, opts = {}, existingManifest = null) {
  const actions = [];
  let addedPackageScript = existingManifest?.addedPackageScript || null;
  const verifyCmd = buildLocalVerifyCommand(doctor, plan.runnerStack);

  if (!opts.noAnchors) {
    const agentsAbs = path.join(repoRoot, 'AGENTS.md');
    const agentsExists = fs.existsSync(agentsAbs);
    const agentsRaw = agentsExists ? readTextSafe(agentsAbs) : '';
    const readmeTxt = ['README.md', 'README.MD', 'readme.md'].map((n) => readTextSafe(path.join(repoRoot, n))).join('\n');
    const lang = agentsExists
      ? (/[\u4e00-\u9fff]/.test(agentsRaw) ? 'zh' : 'en')
      : (/[\u4e00-\u9fff]/.test(readmeTxt) ? 'zh' : 'en');
    const nativeHints = doctor.stacks.other?.nativeHints || [];
    const block = buildAnchorBlock(lang, verifyCmd, nativeHints);

    if (agentsRaw.includes(ANCHOR_START) && agentsRaw.includes(ANCHOR_END)) {
      const nextAgents = upsertMarkedBlock(agentsRaw, ANCHOR_START, ANCHOR_END, block);
      validateRenderedOutput(nextAgents, 'AGENTS.md');
      if (nextAgents !== agentsRaw) actions.push({ type: 'UPDATE', relPath: 'AGENTS.md', content: nextAgents });
    } else if (doctor.integration.agentsHasVerifyTable && verifyCmd) {
      const lines = splitLines(agentsRaw);
      const row = lang === 'zh'
        ? `| 工程护栏 [engineering-guardrails] | 结构性改动前读 \`docs/ai-context/engineering-index.md\`，改后跑 \`${verifyCmd}\` |`
        : `| Guardrails [engineering-guardrails] | Read \`docs/ai-context/engineering-index.md\` before edits; run \`${verifyCmd}\` after |`;
      const rowIdx = lines.findIndex((l) => l.includes('[engineering-guardrails]'));
      let nextAgents = agentsRaw;
      if (rowIdx >= 0) {
        lines[rowIdx] = row;
        nextAgents = `${lines.join('\n')}\n`;
      } else {
        let sepIdx = lines.findIndex((l) => /^\|[\s:-]+\|/.test(l.trim()));
        if (sepIdx >= 0) {
          let endIdx = sepIdx;
          while (endIdx + 1 < lines.length && lines[endIdx + 1].trim().startsWith('|')) endIdx += 1;
          lines.splice(endIdx + 1, 0, row);
          nextAgents = `${lines.join('\n')}\n`;
        } else {
          nextAgents = upsertMarkedBlock(agentsRaw, ANCHOR_START, ANCHOR_END, block);
        }
      }
      validateRenderedOutput(nextAgents, 'AGENTS.md');
      if (nextAgents !== agentsRaw) {
        actions.push({ type: agentsExists ? 'UPDATE' : 'CREATE', relPath: 'AGENTS.md', content: nextAgents });
      }
    } else {
      const nextAgents = upsertMarkedBlock(agentsRaw, ANCHOR_START, ANCHOR_END, block);
      validateRenderedOutput(nextAgents, 'AGENTS.md');
      if (nextAgents !== agentsRaw) {
        actions.push({ type: agentsExists ? 'UPDATE' : 'CREATE', relPath: 'AGENTS.md', content: nextAgents });
      }
    }

    for (const ptrFile of ['CLAUDE.md', 'GEMINI.md']) {
      const absPtr = path.join(repoRoot, ptrFile);
      if (!fs.existsSync(absPtr)) continue;
      const rawPtr = readTextSafe(absPtr);
      if (rawPtr.includes('[engineering-guardrails]') || rawPtr.includes('AGENTS.md')) continue;
      const ptrLine = `<!-- [engineering-guardrails] --> Follow [AGENTS.md](./AGENTS.md)`
        + (verifyCmd ? ` and run \`${verifyCmd}\` after structural changes.` : '.');
      const sep = rawPtr.trim().length > 0 ? (rawPtr.endsWith('\n') ? '' : '\n') : '';
      const nextPtr = `${rawPtr}${sep}${ptrLine}\n`;
      validateRenderedOutput(nextPtr, ptrFile);
      actions.push({ type: 'UPDATE', relPath: ptrFile, content: nextPtr });
    }

    if (plan.runnerStack === 'node') {
      const pkgAbs = path.join(repoRoot, 'package.json');
      if (fs.existsSync(pkgAbs)) {
        const pkgObj = readJsonSafe(pkgAbs);
        if (pkgObj && typeof pkgObj === 'object' && !Array.isArray(pkgObj)) {
          const scripts = (pkgObj.scripts && typeof pkgObj.scripts === 'object') ? pkgObj.scripts : {};
          if (!Object.hasOwn(scripts, 'guardrails') && !Object.hasOwn(scripts, 'guardrails:check')) {
            pkgObj.scripts = { ...scripts, guardrails: 'node scripts/guardrails/check-runner.mjs --enforce' };
            addedPackageScript = 'guardrails';
            const nextPkg = `${JSON.stringify(pkgObj, null, 2)}\n`;
            validateRenderedOutput(nextPkg, 'package.json');
            actions.push({ type: 'UPDATE', relPath: 'package.json', content: nextPkg });
          }
        }
      }
    }
  }

  if (opts.installGitHook && verifyCmd && fs.existsSync(path.join(repoRoot, '.git'))
    && fs.statSync(path.join(repoRoot, '.git')).isDirectory()) {
    const hookRel = '.git/hooks/pre-push';
    const hookAbs = path.join(repoRoot, hookRel);
    const hookExists = fs.existsSync(hookAbs);
    const existingHook = hookExists ? readTextSafe(hookAbs) : '#!/usr/bin/env sh\nset -e\n';
    const hookBlock = `${HOOK_START}\n${verifyCmd}\n${HOOK_END}`;
    const nextHook = upsertMarkedBlock(existingHook, HOOK_START, HOOK_END, hookBlock);
    validateRenderedOutput(nextHook, hookRel);
    if (!hookExists || nextHook !== existingHook) {
      actions.push({ type: hookExists ? 'UPDATE' : 'CREATE', relPath: hookRel, content: nextHook, mode: 0o755 });
    }
  }
  return { actions, addedPackageScript };
}

function mergePatterns(existingList = [], addedList = []) {
  const out = [];
  for (const item of [...(Array.isArray(existingList) ? existingList : []), ...(Array.isArray(addedList) ? addedList : [])]) {
    if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
    }
  }
  return out;
}

function makeManifestObj(doctor, plan, managedHashes, owned, existingManifest = null) {
  const obj = {
    skillVersion: SKILL_VERSION,
    channel: plan.channel || 'local',
    tier: plan.tier,
    mode: plan.mode,
    runnerStack: plan.runnerStack,
    enabled: plan.enabled,
    skipped: plan.skipped,
    secretSafePatterns: mergePatterns(plan.secretSafePatterns),
    java: doctor.stacks.java.detected
      ? {
          moduleDir: doctor.stacks.java.moduleDir,
          buildTool: doctor.stacks.java.buildTool,
          rootPackage: doctor.stacks.java.rootPackage,
          features: doctor.stacks.java.features,
        }
      : null,
    managed: Object.fromEntries(Object.entries(managedHashes).sort(([a], [b]) => a.localeCompare(b))),
    owned,
    counters: plan.counters || {},
  };
  if (plan.fullSelfTest) obj.fullSelfTest = true;
  if (plan.addedPackageScript) obj.addedPackageScript = plan.addedPackageScript;
  for (const preservedKey of ['migrationSubdirs', 'envIgnoreVars', 'srcDirs']) {
    if (existingManifest && Object.hasOwn(existingManifest, preservedKey)) {
      obj[preservedKey] = existingManifest[preservedKey];
    }
  }
  return obj;
}

export function runInstall(targetRepo, opts = {}) {
  const doctor = runDoctor(targetRepo);
  const repoRoot = path.resolve(doctor.repoRoot);
  if (fs.existsSync(path.join(repoRoot, MANIFEST_REL))) {
    throw new Error('Manifest already exists; use `upgrade` or `adopt` instead of `install`');
  }
  const mode = opts.mode || doctor.recommendation.mode;
  const resolved = resolveEnabledAndSkipped(doctor.recommendation, doctor, {
    tier: opts.tier, channel: opts.channel, runner: opts.runner, enable: opts.enable || [], disable: opts.disable || [],
  });
  const plan = {
    runnerStack: resolved.runnerStack,
    channel: resolved.channel,
    tier: resolved.tier,
    mode,
    enabled: resolved.enabled,
    skipped: resolved.skipped,
    secretSafePatterns: mergePatterns(opts.safeSecretPatterns),
    counters: {},
    fullSelfTest: Boolean(opts.includeFullSelftest),
  };
  const desired = buildDesiredManagedFiles(doctor, plan);
  const owned = collectOwnedFiles(repoRoot, doctor, null);
  const ownedSet = new Set(owned);
  const actions = [];
  const managedHashes = {};

  for (const [relPath, content] of desired) {
    if (ownedSet.has(relPath)) {
      actions.push({ type: 'SKIP-OWNED', relPath });
      continue;
    }
    const exists = fs.existsSync(path.join(repoRoot, relPath));
    actions.push({ type: exists ? 'UPDATE' : 'CREATE', relPath, content });
    managedHashes[relPath] = sha256(content);
  }
  ensureArchunitPropertiesAction(repoRoot, doctor, plan, owned, actions);
  const anchorRes = buildAnchorActions(repoRoot, doctor, plan, opts, null);
  plan.addedPackageScript = anchorRes.addedPackageScript;
  actions.push(...anchorRes.actions);
  for (const rel of owned) {
    if (!desired.has(rel) && !actions.some((a) => a.relPath === rel && a.type === 'CREATE')) {
      actions.push({ type: 'SKIP-OWNED', relPath: rel });
    }
  }
  const manifestContent = `${JSON.stringify(makeManifestObj(doctor, plan, managedHashes, owned, null), null, 2)}\n`;
  validateRenderedOutput(manifestContent, MANIFEST_REL);
  actions.push({ type: 'CREATE', relPath: MANIFEST_REL, content: manifestContent });
  applyActions(repoRoot, actions, Boolean(opts.dryRun));
  return { repoRoot: doctor.repoRoot, actions, manifest: JSON.parse(manifestContent) };
}

export function runAdopt(targetRepo, opts = {}) {
  const doctor = runDoctor(targetRepo);
  const repoRoot = path.resolve(doctor.repoRoot);
  const existingManifest = readJsonSafe(path.join(repoRoot, MANIFEST_REL));
  const mode = opts.mode || doctor.recommendation.mode;
  const resolved = resolveEnabledAndSkipped(doctor.recommendation, doctor, {
    tier: opts.tier,
    channel: opts.channel || existingManifest?.channel,
    runner: opts.runner,
    enable: opts.enable || [],
    disable: opts.disable || [],
  });
  const plan = {
    runnerStack: resolved.runnerStack,
    channel: resolved.channel,
    tier: resolved.tier,
    mode,
    enabled: resolved.enabled,
    skipped: resolved.skipped,
    secretSafePatterns: mergePatterns(existingManifest?.secretSafePatterns, opts.safeSecretPatterns),
    counters: existingManifest?.counters || {},
    fullSelfTest: opts.includeFullSelftest !== undefined
      ? Boolean(opts.includeFullSelftest)
      : Boolean(existingManifest?.fullSelfTest),
  };
  const desired = buildDesiredManagedFiles(doctor, plan);
  const owned = collectOwnedFiles(repoRoot, doctor, existingManifest);
  const ownedSet = new Set(owned);
  const actions = [];
  const managedHashes = {};

  for (const [relPath, content] of desired) {
    if (ownedSet.has(relPath)) {
      actions.push({ type: 'SKIP-OWNED', relPath });
      continue;
    }
    const exists = fs.existsSync(path.join(repoRoot, relPath));
    actions.push({ type: exists ? 'UPDATE' : 'CREATE', relPath, content });
    managedHashes[relPath] = sha256(content);
  }
  if (doctor.stacks.java.detected) {
    const replacesRepo = resolved.enabled.includes('java-config') || resolved.enabled.includes('java-migration');
    for (const rel of doctor.legacyFiles) {
      if (/\/RepoGuardrailTest\.java$/i.test(rel) && replacesRepo) {
        actions.push({ type: 'DELETE', relPath: rel, note: 'replaced by modular Java guardrails' });
      } else if (/\/IndexGuardrailTest\.java$/i.test(rel) && !resolved.enabled.includes('java-index')) {
        actions.push({ type: 'DELETE', relPath: rel, note: 'covered by root runner index check' });
      }
    }
  }
  ensureArchunitPropertiesAction(repoRoot, doctor, plan, owned, actions);
  const anchorRes = buildAnchorActions(repoRoot, doctor, plan, opts, existingManifest);
  plan.addedPackageScript = anchorRes.addedPackageScript;
  actions.push(...anchorRes.actions);
  for (const rel of owned) {
    if (!actions.some((a) => a.relPath === rel && a.type === 'CREATE')) {
      actions.push({ type: 'SKIP-OWNED', relPath: rel });
    }
  }
  const manifestContent = `${JSON.stringify(makeManifestObj(doctor, plan, managedHashes, owned, existingManifest), null, 2)}\n`;
  validateRenderedOutput(manifestContent, MANIFEST_REL);
  actions.push({ type: existingManifest ? 'UPDATE' : 'CREATE', relPath: MANIFEST_REL, content: manifestContent });
  applyActions(repoRoot, actions, Boolean(opts.dryRun));
  return { repoRoot: doctor.repoRoot, actions, manifest: JSON.parse(manifestContent) };
}

export function runUpgrade(targetRepo, opts = {}) {
  const doctor = runDoctor(targetRepo);
  const repoRoot = path.resolve(doctor.repoRoot);
  const existing = readJsonSafe(path.join(repoRoot, MANIFEST_REL));
  if (!existing || !existing.managed) {
    throw new Error('No .guardrails/manifest.json found; run `install` or `adopt` first');
  }
  const runnerStack = (opts.runner && opts.runner !== 'auto')
    ? opts.runner
    : (existing.runnerStack || doctor.recommendation.runnerStack);
  const channel = opts.channel || existing.channel || doctor.recommendation.channel;
  const tier = opts.tier || existing.tier || doctor.recommendation.tier;
  const mode = opts.mode || existing.mode || doctor.recommendation.mode;
  const recomputePlan = Boolean(opts.channel || opts.tier || (opts.runner && opts.runner !== 'auto'));

  let enabled;
  let skipped;
  if (recomputePlan) {
    ({ enabled, skipped } = computeStackPlan(doctor, {
      runnerStack, channel, tier, explicitTier: Boolean(opts.tier),
    }));
  } else {
    enabled = Array.isArray(existing.enabled) ? [...existing.enabled] : [...doctor.recommendation.enabled];
    skipped = { ...(existing.skipped || doctor.recommendation.skipped) };
  }
  for (const id of opts.enable || []) {
    if (!enabled.includes(id)) enabled.push(id);
    delete skipped[id];
  }
  for (const id of opts.disable || []) {
    enabled = enabled.filter((x) => x !== id);
    skipped[id] = 'disabled via --disable';
  }

  const plan = {
    runnerStack,
    channel,
    tier,
    mode,
    enabled: Array.from(new Set(enabled)),
    skipped,
    secretSafePatterns: mergePatterns(existing.secretSafePatterns, opts.safeSecretPatterns),
    counters: existing.counters || {},
    fullSelfTest: opts.includeFullSelftest !== undefined
      ? Boolean(opts.includeFullSelftest)
      : Boolean(existing.fullSelfTest),
  };
  const desired = buildDesiredManagedFiles(doctor, plan);
  const owned = collectOwnedFiles(repoRoot, doctor, existing);
  const ownedSet = new Set(owned);
  const actions = [];
  const nextManaged = {};

  for (const [relPath, content] of desired) {
    if (ownedSet.has(relPath)) {
      actions.push({ type: 'SKIP-OWNED', relPath });
      continue;
    }
    const abs = path.join(repoRoot, relPath);
    const oldSha = existing.managed[relPath];
    const newSha = sha256(content);
    if (!fs.existsSync(abs)) {
      actions.push({ type: 'CREATE', relPath, content });
      nextManaged[relPath] = newSha;
    } else if (oldSha && !diskMatchesHash(abs, oldSha) && !opts.force) {
      actions.push({ type: 'KEEP-MODIFIED', relPath, note: 'hand-edited; pass --force to overwrite' });
      nextManaged[relPath] = oldSha;
    } else if (!oldSha || oldSha !== newSha || !diskMatchesHash(abs, newSha) || opts.force) {
      actions.push({ type: 'UPDATE', relPath, content });
      nextManaged[relPath] = newSha;
    } else {
      nextManaged[relPath] = oldSha;
    }
  }
  for (const [oldRel, oldSha] of Object.entries(existing.managed || {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (desired.has(oldRel) || ownedSet.has(oldRel)) continue;
    const abs = path.join(repoRoot, oldRel);
    if (!fs.existsSync(abs)) continue;
    if (oldSha && !diskMatchesHash(abs, oldSha) && !opts.force) {
      actions.push({ type: 'KEEP-MODIFIED', relPath: oldRel, note: 'hand-edited; pass --force to remove' });
      nextManaged[oldRel] = oldSha;
    } else {
      actions.push({ type: 'DELETE', relPath: oldRel, note: 'removed by updated plan' });
    }
  }
  ensureArchunitPropertiesAction(repoRoot, doctor, plan, owned, actions);
  const anchorRes = buildAnchorActions(repoRoot, doctor, plan, opts, existing);
  plan.addedPackageScript = anchorRes.addedPackageScript;
  actions.push(...anchorRes.actions);
  for (const rel of owned) {
    if (!actions.some((a) => a.relPath === rel && a.type === 'CREATE')) {
      actions.push({ type: 'SKIP-OWNED', relPath: rel });
    }
  }
  const manifestContent = `${JSON.stringify(makeManifestObj(doctor, plan, nextManaged, owned, existing), null, 2)}\n`;
  validateRenderedOutput(manifestContent, MANIFEST_REL);
  actions.push({ type: 'UPDATE', relPath: MANIFEST_REL, content: manifestContent });
  applyActions(repoRoot, actions, Boolean(opts.dryRun));
  return { repoRoot: doctor.repoRoot, actions, manifest: JSON.parse(manifestContent) };
}

export function runStatus(targetRepo) {
  const doctor = runDoctor(targetRepo);
  const repoRoot = path.resolve(doctor.repoRoot);
  const manifest = readJsonSafe(path.join(repoRoot, MANIFEST_REL));
  if (!manifest) {
    return {
      installed: false,
      repoRoot: doctor.repoRoot,
      guardrailsState: doctor.guardrailsState,
      skillVersion: null,
      mode: null,
      tier: null,
      modified: [],
      missing: [],
      outdated: [],
      owned: [],
    };
  }
  const plan = {
    runnerStack: manifest.runnerStack || doctor.recommendation.runnerStack,
    tier: manifest.tier || doctor.recommendation.tier,
    mode: manifest.mode || doctor.recommendation.mode,
    enabled: manifest.enabled || [],
    skipped: manifest.skipped || {},
    counters: manifest.counters || {},
    fullSelfTest: Boolean(manifest.fullSelfTest),
  };
  const desired = buildDesiredManagedFiles(doctor, plan);
  const modified = [];
  const missing = [];
  const outdated = [];
  for (const [relPath, recordedSha] of Object.entries(manifest.managed || {})) {
    const abs = path.join(repoRoot, relPath);
    if (!fs.existsSync(abs)) {
      missing.push(relPath);
      continue;
    }
    if (!diskMatchesHash(abs, recordedSha)) modified.push(relPath);
    const tplContent = desired.get(relPath);
    if (tplContent && sha256(tplContent) !== recordedSha) outdated.push(relPath);
  }
  if (manifest.skillVersion !== SKILL_VERSION) {
    for (const relPath of Object.keys(manifest.managed || {})) {
      if (!missing.includes(relPath) && !outdated.includes(relPath)) outdated.push(relPath);
    }
  }
  return {
    installed: true,
    repoRoot: doctor.repoRoot,
    guardrailsState: doctor.guardrailsState,
    skillVersion: manifest.skillVersion,
    channel: manifest.channel || null,
    mode: manifest.mode,
    tier: manifest.tier,
    enabled: manifest.enabled,
    secretSafePatterns: manifest.secretSafePatterns || [],
    modified: modified.sort(),
    missing: missing.sort(),
    outdated: outdated.sort(),
    owned: manifest.owned || [],
  };
}

export function runRemove(targetRepo, opts = {}) {
  const absTarget = path.resolve(targetRepo || '.');
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isDirectory()) {
    throw new Error(`Target repository directory does not exist: ${normalizePath(absTarget)}`);
  }
  const repoRoot = findGitRoot(absTarget, absTarget);
  const manifest = readJsonSafe(path.join(repoRoot, MANIFEST_REL));
  if (!manifest) {
    throw new Error('No .guardrails/manifest.json found; nothing managed to remove');
  }
  const actions = [];
  for (const relPath of Object.keys(manifest.managed || {}).sort()) {
    if (fs.existsSync(path.join(repoRoot, relPath))) {
      actions.push({ type: 'DELETE', relPath });
    }
  }
  for (const relPath of (manifest.owned || []).slice().sort()) {
    if (fs.existsSync(path.join(repoRoot, relPath))) {
      actions.push({ type: opts.purgeOwned ? 'DELETE' : 'SKIP-OWNED', relPath });
    }
  }
  const agentsAbs = path.join(repoRoot, 'AGENTS.md');
  if (fs.existsSync(agentsAbs)) {
    const rawAgents = readTextSafe(agentsAbs);
    let cleaned = stripMarkedBlock(rawAgents, ANCHOR_START, ANCHOR_END);
    cleaned = splitLines(cleaned).filter((l) => !l.includes('[engineering-guardrails]')).join('\n').trim();
    if (!cleaned) {
      actions.push({ type: 'DELETE', relPath: 'AGENTS.md', note: 'empty after removing guardrail anchor' });
    } else if (`${cleaned}\n` !== rawAgents) {
      actions.push({ type: 'UPDATE', relPath: 'AGENTS.md', content: `${cleaned}\n`, note: 'removed guardrail anchor' });
    }
  }
  for (const ptrFile of ['CLAUDE.md', 'GEMINI.md']) {
    const absPtr = path.join(repoRoot, ptrFile);
    if (!fs.existsSync(absPtr)) continue;
    const rawPtr = readTextSafe(absPtr);
    const keptLines = splitLines(rawPtr).filter((l) => !l.includes('[engineering-guardrails]'));
    const nextPtr = keptLines.length > 0 ? `${keptLines.join('\n').replace(/\n*$/, '')}\n` : '';
    if (nextPtr !== rawPtr) {
      actions.push({ type: 'UPDATE', relPath: ptrFile, content: nextPtr, note: 'removed guardrail pointer' });
    }
  }
  if (manifest.addedPackageScript) {
    const pkgAbs = path.join(repoRoot, 'package.json');
    const pkgObj = fs.existsSync(pkgAbs) ? readJsonSafe(pkgAbs) : null;
    const cmdVal = pkgObj?.scripts?.[manifest.addedPackageScript];
    if (typeof cmdVal === 'string' && cmdVal.includes('check-runner.mjs')) {
      delete pkgObj.scripts[manifest.addedPackageScript];
      actions.push({ type: 'UPDATE', relPath: 'package.json', content: `${JSON.stringify(pkgObj, null, 2)}\n`, note: 'removed guardrails script' });
    }
  }
  const hookRel = '.git/hooks/pre-push';
  const hookAbs = path.join(repoRoot, hookRel);
  if (fs.existsSync(hookAbs)) {
    const rawHook = readTextSafe(hookAbs);
    if (rawHook.includes(HOOK_START)) {
      const cleanedHook = stripMarkedBlock(rawHook, HOOK_START, HOOK_END).trim();
      const nonShebang = splitLines(cleanedHook).filter((l) => l.trim() && !l.trim().startsWith('#!') && l.trim() !== 'set -e');
      if (nonShebang.length === 0) {
        actions.push({ type: 'DELETE', relPath: hookRel, note: 'removed guardrail pre-push hook' });
      } else {
        actions.push({ type: 'UPDATE', relPath: hookRel, content: `${cleanedHook}\n`, mode: 0o755, note: 'removed guardrail block from pre-push' });
      }
    }
  }
  actions.push({ type: 'DELETE', relPath: MANIFEST_REL });
  applyActions(repoRoot, actions, Boolean(opts.dryRun));
  return { repoRoot: normalizePath(repoRoot), actions };
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guardrails-cli-test-'));
  try {
    // 1. renderJavaTemplate feature stripping
    const archTpl = readTextSafe(path.join(SKILL_ROOT, 'assets', 'java-microservice', 'ArchitectureGuardrailTest.java.tpl'));
    if (archTpl.includes('// guardrails:feature')) {
      const stripped = renderJavaTemplate(archTpl, {
        rootPackage: 'com.acme.demo',
        features: { feign: false, dubbo: false, grpc: false, httpExchange: false },
      });
      if (stripped.includes('JavaField') || stripped.includes('DubboService') || stripped.includes('FeignClient')) {
        throw new Error('renderJavaTemplate failed to strip disabled feign/dubbo/grpc blocks');
      }
      if (!stripped.includes('package com.acme.demo.guardrails;')) {
        throw new Error('renderJavaTemplate did not replace {{ROOT_PACKAGE}}');
      }
    } else {
      const sampleTpl = [
        'package {{ROOT_PACKAGE}}.guardrails;',
        '// guardrails:feature dubbo',
        'import com.tngtech.archunit.core.domain.JavaField;',
        '// guardrails:end',
        'class T {}',
      ].join('\n');
      const stripped = renderJavaTemplate(sampleTpl, { rootPackage: 'com.acme.demo', features: { dubbo: false } });
      if (stripped.includes('JavaField') || !stripped.includes('package com.acme.demo.guardrails;')) {
        throw new Error('renderJavaTemplate synthetic stripping failed');
      }
    }

    // 2. pnpm-workspace.yaml & package.json#workspaces parsing
    const wsRepo = path.join(tmp, 'ws-repo');
    fs.mkdirSync(path.join(wsRepo, 'frontend'), { recursive: true });
    fs.mkdirSync(path.join(wsRepo, 'apps', 'mini'), { recursive: true });
    fs.mkdirSync(path.join(wsRepo, 'packages', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(wsRepo, 'pnpm-workspace.yaml'), 'packages:\n  - "frontend"\n  - "apps/*"\n  - "!apps/ignored"\n', 'utf8');
    fs.writeFileSync(path.join(wsRepo, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }), 'utf8');
    const ws = discoverWorkspaces(wsRepo);
    for (const expected of ['frontend', 'apps/mini', 'packages/shared']) {
      if (!ws.includes(expected)) throw new Error(`discoverWorkspaces missed ${expected}: ${JSON.stringify(ws)}`);
    }

    // 3. Output self-check catches machine-local absolute path
    const badPath = `${'D:'}\\secret\\x.xml`;
    let caught = false;
    try {
      validateRenderedOutput(`path = "${badPath}"\n`, 'test.md');
    } catch {
      caught = true;
    }
    if (!caught) throw new Error('validateRenderedOutput failed to reject machine-local path');

    // 4. Full lifecycle: doctor -> install -> upgrade (respects hand edit) -> status -> remove
    const repo = path.join(tmp, 'lifecycle-repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts', 'guardrails', 'baselines'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'echo ok' } }), 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'scripts', 'guardrails', 'baselines', 'custom.baseline.txt'), 'keep-me\n', 'utf8');

    const doc = runDoctor(repo);
    if (doc.recommendation.runnerStack !== 'node' || doc.recommendation.tier !== 'lite') {
      throw new Error(`Unexpected doctor recommendation: ${JSON.stringify(doc.recommendation)}`);
    }
    runInstall(repo, { dryRun: true });
    if (fs.existsSync(path.join(repo, MANIFEST_REL))) {
      throw new Error('install --dry-run mutated filesystem');
    }
    runInstall(repo, {});
    const runnerRel = 'scripts/guardrails/check-runner.mjs';
    const runnerAbs = path.join(repo, runnerRel);
    if (!fs.existsSync(runnerAbs) || !fs.existsSync(path.join(repo, MANIFEST_REL))) {
      throw new Error('install did not create runner or manifest');
    }
    // Hand-edit managed runner and verify upgrade preserves it without --force
    fs.appendFileSync(runnerAbs, '// hand-edited\n', 'utf8');
    const upg = runUpgrade(repo, {});
    if (!upg.actions.some((a) => a.type === 'KEEP-MODIFIED' && a.relPath === runnerRel)) {
      throw new Error('upgrade did not preserve hand-edited file');
    }
    if (!fs.readFileSync(runnerAbs, 'utf8').includes('// hand-edited')) {
      throw new Error('upgrade overwrote hand-edited file');
    }
    const st = runStatus(repo);
    if (!st.installed || !st.modified.includes(runnerRel)) {
      throw new Error(`status missed modified file: ${JSON.stringify(st)}`);
    }
    runRemove(repo, { dryRun: true });
    if (!fs.existsSync(runnerAbs)) {
      throw new Error('remove --dry-run mutated filesystem');
    }
    runRemove(repo, {});
    if (fs.existsSync(runnerAbs) || fs.existsSync(path.join(repo, MANIFEST_REL))) {
      throw new Error('remove did not delete managed files/manifest');
    }
    if (fs.existsSync(path.join(repo, 'AGENTS.md'))) {
      throw new Error('remove did not delete empty AGENTS.md anchor file');
    }
    const pkgAfterRemove = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    if (Object.hasOwn(pkgAfterRemove.scripts || {}, 'guardrails')) {
      throw new Error('remove did not strip added guardrails script from package.json');
    }
    if (!fs.existsSync(path.join(repo, 'scripts', 'guardrails', 'baselines', 'custom.baseline.txt'))) {
      throw new Error('remove deleted owned baseline without --purge-owned');
    }

    // 4b. Slim deployment passes --self-test; upgrade --mode enforce & --disable delete retired files
    runInstall(repo, { tier: 'full' });
    const slimRunner = fs.readFileSync(runnerAbs, 'utf8');
    if (slimRunner.includes('guardrails:selftest-full-start')) {
      throw new Error('renderCommonTemplate left selftest-full markers in slim runner');
    }
    const slimSelf = spawnSync(process.execPath, [runnerAbs, '--self-test'], { encoding: 'utf8' });
    if (slimSelf.status !== 0 || !slimSelf.stdout.includes('[PASS]')) {
      throw new Error(`Slim deployed runner --self-test failed: ${slimSelf.stdout}\n${slimSelf.stderr}`);
    }
    const promoted = runUpgrade(repo, { mode: 'enforce' });
    if (promoted.manifest.mode !== 'enforce') throw new Error('upgrade --mode enforce did not update manifest');
    runRemove(repo, {});

    // 5. Legacy adopt cycle (mixed Node + Java, preserves custom check & baselines, retires RepoGuardrailTest)
    const legacyRepo = path.join(tmp, 'legacy-adopt');
    fs.mkdirSync(path.join(legacyRepo, 'scripts', 'guardrails', 'checks'), { recursive: true });
    fs.mkdirSync(path.join(legacyRepo, 'scripts', 'guardrails', 'baselines'), { recursive: true });
    fs.mkdirSync(path.join(legacyRepo, 'backend', 'src', 'main', 'java', 'com', 'acme'), { recursive: true });
    fs.mkdirSync(path.join(legacyRepo, 'backend', 'src', 'main', 'resources', 'db', 'migration'), { recursive: true });
    fs.mkdirSync(path.join(legacyRepo, 'backend', 'src', 'test', 'java', 'com', 'acme', 'guardrails'), { recursive: true });
    fs.mkdirSync(path.join(legacyRepo, 'backend', 'src', 'test', 'resources', 'guardrails-archunit-store'), { recursive: true });
    fs.writeFileSync(path.join(legacyRepo, 'package.json'), JSON.stringify({ name: 'legacy' }), 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'scripts', 'guardrails', 'check-runner.mjs'), '// v2\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'scripts', 'guardrails', 'checks', 'check-contract-freshness.mjs'), '// custom\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'scripts', 'guardrails', 'baselines', 'check-env-parity.baseline.txt'), 'b1\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'backend', 'pom.xml'), '<project><dependencies><dependency><artifactId>flyway-core</artifactId></dependency><dependency><artifactId>archunit-junit5</artifactId></dependency></dependencies></project>\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'backend', 'src', 'main', 'java', 'com', 'acme', 'App.java'), 'package com.acme;\nclass App {}\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'backend', 'src', 'test', 'java', 'com', 'acme', 'guardrails', 'RepoGuardrailTest.java'), 'package com.acme.guardrails;\nclass RepoGuardrailTest {}\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'backend', 'src', 'test', 'resources', 'guardrails-config-allowlist.txt'), 'allow=1\n', 'utf8');
    fs.writeFileSync(path.join(legacyRepo, 'backend', 'src', 'test', 'resources', 'guardrails-archunit-store', 'stored.rules'), 'r1\n', 'utf8');
    // Keep < 30 active source files to verify legacy full guardrails are never downgraded to lite during adopt
    const adopted = runAdopt(legacyRepo, {});
    if (fs.existsSync(path.join(legacyRepo, 'backend', 'src', 'test', 'java', 'com', 'acme', 'guardrails', 'RepoGuardrailTest.java'))) {
      throw new Error('adopt did not retire RepoGuardrailTest.java');
    }
    if (fs.existsSync(path.join(legacyRepo, 'backend', 'src', 'test', 'java', 'com', 'acme', 'guardrails', 'IndexGuardrailTest.java'))) {
      throw new Error('adopt installed duplicate IndexGuardrailTest.java when Node runner owns index');
    }
    for (const keptOwned of [
      'scripts/guardrails/checks/check-contract-freshness.mjs',
      'scripts/guardrails/baselines/check-env-parity.baseline.txt',
      'backend/src/test/resources/guardrails-config-allowlist.txt',
      'backend/src/test/resources/guardrails-archunit-store/stored.rules',
    ]) {
      if (!adopted.manifest.owned.includes(keptOwned) || !fs.existsSync(path.join(legacyRepo, keptOwned))) {
        throw new Error(`adopt did not preserve owned file: ${keptOwned}`);
      }
    }

    console.log('[PASS] guardrails.mjs --self-test verified');
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  if (argv.includes('--self-test')) return { cmd: 'self-test', repo: '.', opts: {} };
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) return { cmd: 'help', repo: '.', opts: {} };
  const cmd = argv[0];
  const validCmds = new Set(['doctor', 'install', 'upgrade', 'promote', 'adopt', 'status', 'remove']);
  if (!validCmds.has(cmd)) throw new Error(`Unknown command: ${cmd}`);
  let repo = null;
  const opts = {
    json: false, dryRun: false, force: false, purgeOwned: false,
    includeFullSelftest: false, noAnchors: false, installGitHook: false,
    tier: null, mode: null, channel: null, runner: null, enable: [], disable: [], safeSecretPatterns: [],
  };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--purge-owned') opts.purgeOwned = true;
    else if (a === '--include-full-selftest') opts.includeFullSelftest = true;
    else if (a === '--no-anchors') opts.noAnchors = true;
    else if (a === '--install-git-hook') opts.installGitHook = true;
    else if (a === '--tier') {
      i += 1;
      if (!['lite', 'full'].includes(argv[i])) throw new Error('--tier must be lite or full');
      opts.tier = argv[i];
    } else if (a === '--mode') {
      i += 1;
      if (!['warn', 'enforce'].includes(argv[i])) throw new Error('--mode must be warn or enforce');
      opts.mode = argv[i];
    } else if (a === '--channel') {
      i += 1;
      if (!['local', 'existing-test', 'ci'].includes(argv[i])) {
        throw new Error('--channel must be local, existing-test, or ci');
      }
      opts.channel = argv[i];
    } else if (a === '--runner') {
      i += 1;
      if (!['auto', 'java', 'node', 'python'].includes(argv[i])) {
        throw new Error('--runner must be auto, java, node, or python');
      }
      opts.runner = argv[i];
    } else if (a === '--safe-secret-pattern') {
      i += 1;
      if (!argv[i]) throw new Error('--safe-secret-pattern requires a regex string');
      try {
        // Validate regex syntax eagerly
        void new RegExp(argv[i]);
      } catch (err) {
        throw new Error(`Invalid --safe-secret-pattern regex '${argv[i]}': ${err.message}`);
      }
      opts.safeSecretPatterns.push(argv[i]);
    } else if (a === '--enable') {
      i += 1;
      if (!argv[i]) throw new Error('--enable requires comma-separated list');
      opts.enable.push(...argv[i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--disable') {
      i += 1;
      if (!argv[i]) throw new Error('--disable requires comma-separated list');
      opts.disable.push(...argv[i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown flag: ${a}`);
    } else if (repo === null) {
      repo = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }
  return { cmd, repo: repo || '.', opts };
}

function main() {
  try {
    const { cmd, repo, opts } = parseCli(process.argv.slice(2));
    if (cmd === 'help') {
      console.log('Usage: node guardrails.mjs <doctor|install|upgrade|promote|adopt|status|remove> [repo] [flags] | --self-test');
      process.exit(0);
    }
    if (cmd === 'self-test') process.exit(runSelfTest());
    if (cmd === 'doctor') {
      const res = runDoctor(repo);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(
          `Repo: ${res.repoRoot} | State: ${res.guardrailsState} | Channel: ${res.recommendation.channel}`
            + ` | Tier: ${res.recommendation.tier} | Mode: ${res.recommendation.mode}`,
        );
        console.log(`Enabled: ${res.recommendation.enabled.join(', ') || '(none)'}`);
        if (res.recommendation.localVerifyCommand) console.log(`Local Verify: ${res.recommendation.localVerifyCommand}`);
        const sm = res.existingTools.secretManagement;
        if (sm?.recognizedMarkers?.length) console.log(`Secret Markers (recognized): ${sm.recognizedMarkers.join(', ')}`);
        if (sm?.customWrappers?.length) {
          console.log(`Secret Markers (custom): ${sm.customWrappers.map((w) => `${w.shape} (${w.count})`).join(', ')}`);
        }
        for (const [k, v] of Object.entries(res.recommendation.skipped)) console.log(`Skipped ${k}: ${v}`);
        for (const c of res.recommendation.conflicts) console.log(`[CONFLICT] ${c.code}: ${c.message}`);
      }
      process.exit(0);
    }
    if (cmd === 'status') {
      const res = runStatus(repo);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }
    if (cmd === 'install') runInstall(repo, opts);
    else if (cmd === 'adopt') runAdopt(repo, opts);
    else if (cmd === 'upgrade') runUpgrade(repo, opts);
    else if (cmd === 'promote') runUpgrade(repo, { ...opts, mode: 'enforce' });
    else if (cmd === 'remove') runRemove(repo, opts);
    process.exit(0);
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(2);
  }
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

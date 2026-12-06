#!/usr/bin/env node
/**
 * @guardrails-version 3.0.0
 * Deterministic CLI for engineering-guardrails (`assets/tools/guardrails.mjs`).
 * Runs from the skill directory; never copied into target repositories.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKILL_VERSION = '3.0.0';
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

const MACHINE_PATH_RE = new RegExp('(?:^|[\\s"\'`(])(?:[A-Za-z]:\\\\|/Users/|/home/)');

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

function parseMavenModules(pomPath, repoRoot) {
  const xml = readTextSafe(pomPath);
  if (!xml) return [];
  const modBlock = xml.match(/<modules>([\s\S]*?)<\/modules>/i);
  if (!modBlock) return [];
  const baseDir = path.dirname(pomPath);
  const out = [];
  for (const m of modBlock[1].matchAll(/<module>\s*([^<\s]+)\s*<\/module>/gi)) {
    const abs = path.resolve(baseDir, m[1].trim());
    if (fs.existsSync(abs) && isWithinRoot(abs, repoRoot)) {
      const rel = normalizePath(path.relative(repoRoot, abs));
      if (rel && rel !== '.') out.push(rel);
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
    if (path.basename(jf).endsWith('Application.java') || /@SpringBootApplication\b/.test(content)) {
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
    const isParentPom = buildTool === 'maven' && /<packaging>\s*pom\s*<\/packaging>/i.test(buildText);
    const hasJavaSrc = fs.existsSync(path.join(absDir, 'src', 'main', 'java'))
      || fs.existsSync(path.join(absDir, 'src', 'test', 'java'));
    if (isParentPom && !hasJavaSrc) continue;

    const mainJavaFiles = walkFiles(path.join(absDir, 'src', 'main', 'java'), (p) => p.endsWith('.java'));
    const testJavaFiles = walkFiles(path.join(absDir, 'src', 'test', 'java'), (p) => p.endsWith('.java'));
    const allMainSrc = mainJavaFiles.map((f) => readTextSafe(f)).join('\n');
    const allTestSrc = testJavaFiles.map((f) => readTextSafe(f)).join('\n');
    const resDir = path.join(absDir, 'src', 'main', 'resources');

    const features = {
      feign: /openfeign|FeignClient/i.test(buildText) || /@FeignClient\b|org\.springframework\.cloud\.openfeign/.test(allMainSrc),
      dubbo: /org\.apache\.dubbo|com\.alibaba\.dubbo/i.test(buildText) || /@(?:DubboService|DubboReference)\b|org\.apache\.dubbo|com\.alibaba\.dubbo/.test(allMainSrc),
      grpc: /net\.devh|io\.grpc|grpc-spring-boot/i.test(buildText) || /@GrpcService\b|BlockingStub\b|io\.grpc/.test(allMainSrc),
      httpExchange: /@(?:Http|Get|Post|Put|Delete|Patch)Exchange\b|HttpServiceProxyFactory|org\.springframework\.web\.service\.annotation/.test(allMainSrc),
      flyway: /flyway-core|flywaydb/i.test(buildText) || fs.existsSync(path.join(resDir, 'db', 'migration')),
      liquibase: /liquibase-core|liquibase/i.test(buildText) || fs.existsSync(path.join(resDir, 'db', 'changelog')),
      archunit: /archunit/i.test(buildText) || /com\.tngtech\.archunit/.test(allTestSrc),
      junit5: /junit-jupiter|spring-boot-starter-test/i.test(buildText) || /org\.junit\.jupiter/.test(allTestSrc),
      junit4: (/junit:junit/i.test(buildText) && !/junit-vintage/.test(buildText)) || /\bimport\s+org\.junit\.Test\b/.test(allTestSrc),
    };
    modules.push({
      moduleDir: normalizePath(relDir),
      buildTool,
      rootPackage: detectJavaRootPackage(absDir, buildText),
      features,
    });
  }
  if (modules.length === 0) {
    return {
      detected: false,
      moduleDir: null,
      buildTool: null,
      rootPackage: null,
      features: {
        feign: false, dubbo: false, grpc: false, httpExchange: false,
        flyway: false, liquibase: false, archunit: false, junit5: false, junit4: false,
      },
      modules: [],
    };
  }
  const primary = modules[0];
  return {
    detected: true,
    moduleDir: primary.moduleDir,
    buildTool: primary.buildTool,
    rootPackage: primary.rootPackage,
    features: primary.features,
    modules,
  };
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

  return {
    node: { detected: nodeFiles.length > 0, packageManager: pkgMgr, files: Array.from(new Set(nodeFiles)).sort() },
    python: { detected: pyFiles.length > 0, files: Array.from(new Set(pyFiles)).sort(), alembic, django },
    java: detectJavaStack(repoRoot, workspaces),
  };
}

function detectExistingTools(repoRoot, rootPkg) {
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

  const ciDir = path.join(repoRoot, '.github', 'workflows');
  const ciFiles = fs.existsSync(ciDir)
    ? fs.readdirSync(ciDir).filter((f) => /\.ya?ml$/i.test(f)).sort().map((f) => `.github/workflows/${f}`)
    : [];
  for (const cf of ciFiles) {
    const txt = readTextSafe(path.join(repoRoot, cf));
    for (const tool of ['gitleaks', 'detect-secrets', 'trufflehog']) {
      if (new RegExp(`\\b${tool}\\b`, 'i').test(txt)) secretTools.push(`${cf}:${tool}`);
    }
  }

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
      packageScriptKey,
    },
  };
}

function buildRecommendation(doctor) {
  const { stacks, existingTools, guardrailsState, integration, legacyFiles, activeSourceFiles, archived, staleMonths, dirtyFiles } = doctor;
  let runnerStack = 'none';
  if (stacks.node.detected) runnerStack = 'node';
  else if (stacks.python.detected) runnerStack = 'python';
  else if (stacks.java.detected) runnerStack = 'java';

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

  const enabled = [];
  const skipped = {};

  if (runnerStack === 'node') {
    enabled.push('index');
    if (tier === 'full') enabled.push('env-parity');
    else skipped['env-parity'] = 'lite tier';
  } else if (runnerStack === 'python') {
    enabled.push('index');
    if (tier === 'full') enabled.push('python-config');
    else skipped['python-config'] = 'lite tier';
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
    if (tier === 'full') {
      enabled.push('java-config');
      if (stacks.java.features.flyway) enabled.push('java-migration');
      else skipped['java-migration'] = 'flyway not detected';
      if (stacks.java.features.archunit || stacks.java.features.junit5) enabled.push('java-arch');
      else skipped['java-arch'] = 'archunit/junit5 not detected';
    } else {
      skipped['java-config'] = 'lite tier';
      skipped['java-migration'] = 'lite tier';
      skipped['java-arch'] = 'lite tier';
    }
  }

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

  let stateClassification = 3;
  if (archived || (!stacks.node.detected && !stacks.python.detected && !stacks.java.detected && activeSourceFiles === 0)) {
    stateClassification = 1;
  } else if (dirtyFiles.length > 0 || guardrailsState === 'legacy' || integration.agentsFile !== null || (staleMonths !== null && staleMonths > 12)) {
    stateClassification = 2;
  }

  return { runnerStack, tier, mode, enabled, skipped, counters: {}, conflicts, stateClassification };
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
  const existingTools = detectExistingTools(repoRoot, rootPkg);
  const activeSourceFiles = walkFiles(repoRoot, (p) => SOURCE_EXTS.has(path.extname(p).toLowerCase())).length;
  const { manifest, guardrailsState, legacyFiles, integration } = detectGuardrailsAndIntegration(
    repoRoot, rootPkg, existingTools.secretScanners.tools.length >= 0
      ? (fs.existsSync(path.join(repoRoot, '.github', 'workflows'))
        ? fs.readdirSync(path.join(repoRoot, '.github', 'workflows')).filter((f) => /\.ya?ml$/i.test(f)).sort().map((f) => `.github/workflows/${f}`)
        : [])
      : [],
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
  doctor.recommendation = buildRecommendation(doctor);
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

function resolveEnabledAndSkipped(baseRec, { tier, enable = [], disable = [] }) {
  let enabled = [...baseRec.enabled];
  const skipped = { ...baseRec.skipped };
  if (tier && tier !== baseRec.tier) {
    if (tier === 'full') {
      if (baseRec.runnerStack === 'node' && !enabled.includes('env-parity')) { enabled.push('env-parity'); delete skipped['env-parity']; }
      if (baseRec.runnerStack === 'python' && !enabled.includes('python-config')) { enabled.push('python-config'); delete skipped['python-config']; }
    } else if (tier === 'lite') {
      for (const id of ['env-parity', 'python-config', 'java-config', 'java-migration', 'java-arch']) {
        enabled = enabled.filter((x) => x !== id);
        if (baseRec.enabled.includes(id) || skipped[id]) skipped[id] = 'lite tier';
      }
    }
  }
  for (const id of enable) {
    if (!enabled.includes(id)) enabled.push(id);
    delete skipped[id];
  }
  for (const id of disable) {
    enabled = enabled.filter((x) => x !== id);
    skipped[id] = 'disabled via --disable';
  }
  return { enabled: Array.from(new Set(enabled)), skipped };
}

function buildDesiredManagedFiles(doctor, plan) {
  const files = new Map();
  const addCommon = (tplName, relOut) => {
    const content = readTextSafe(path.join(SKILL_ROOT, 'assets', 'common', tplName));
    if (!content) throw new Error(`Missing common template: ${tplName}`);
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
    } else if (act.type === 'DELETE') {
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        removeEmptyDirsUpward(path.dirname(abs), repoRoot);
      }
    }
  }
}

function makeManifestObj(doctor, plan, managedHashes, owned) {
  return {
    skillVersion: SKILL_VERSION,
    tier: plan.tier,
    mode: plan.mode,
    runnerStack: plan.runnerStack,
    enabled: plan.enabled,
    skipped: plan.skipped,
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
}

export function runInstall(targetRepo, opts = {}) {
  const doctor = runDoctor(targetRepo);
  const repoRoot = path.resolve(doctor.repoRoot);
  if (fs.existsSync(path.join(repoRoot, MANIFEST_REL))) {
    throw new Error('Manifest already exists; use `upgrade` or `adopt` instead of `install`');
  }
  const tier = opts.tier || doctor.recommendation.tier;
  const mode = opts.mode || doctor.recommendation.mode;
  const { enabled, skipped } = resolveEnabledAndSkipped(doctor.recommendation, {
    tier, enable: opts.enable || [], disable: opts.disable || [],
  });
  const plan = { runnerStack: doctor.recommendation.runnerStack, tier, mode, enabled, skipped, counters: {} };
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
  for (const rel of owned) {
    if (!desired.has(rel)) actions.push({ type: 'SKIP-OWNED', relPath: rel });
  }
  const manifestContent = `${JSON.stringify(makeManifestObj(doctor, plan, managedHashes, owned), null, 2)}\n`;
  validateRenderedOutput(manifestContent, MANIFEST_REL);
  actions.push({ type: 'CREATE', relPath: MANIFEST_REL, content: manifestContent });
  applyActions(repoRoot, actions, Boolean(opts.dryRun));
  return { repoRoot: doctor.repoRoot, actions, manifest: JSON.parse(manifestContent) };
}

export function runAdopt(targetRepo, opts = {}) {
  const doctor = runDoctor(targetRepo);
  const repoRoot = path.resolve(doctor.repoRoot);
  const existingManifest = readJsonSafe(path.join(repoRoot, MANIFEST_REL));
  const tier = opts.tier || doctor.recommendation.tier;
  const mode = opts.mode || doctor.recommendation.mode;
  const { enabled, skipped } = resolveEnabledAndSkipped(doctor.recommendation, {
    tier, enable: opts.enable || [], disable: opts.disable || [],
  });
  const plan = { runnerStack: doctor.recommendation.runnerStack, tier, mode, enabled, skipped, counters: existingManifest?.counters || {} };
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
    const replacesRepo = enabled.includes('java-config') || enabled.includes('java-migration');
    for (const rel of doctor.legacyFiles) {
      if (/\/RepoGuardrailTest\.java$/i.test(rel) && replacesRepo) {
        actions.push({ type: 'DELETE', relPath: rel, note: 'replaced by modular Java guardrails' });
      } else if (/\/IndexGuardrailTest\.java$/i.test(rel) && !enabled.includes('java-index')) {
        actions.push({ type: 'DELETE', relPath: rel, note: 'covered by root runner index check' });
      }
    }
  }
  for (const rel of owned) actions.push({ type: 'SKIP-OWNED', relPath: rel });
  const manifestContent = `${JSON.stringify(makeManifestObj(doctor, plan, managedHashes, owned), null, 2)}\n`;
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
  const plan = {
    runnerStack: existing.runnerStack || doctor.recommendation.runnerStack,
    tier: existing.tier || doctor.recommendation.tier,
    mode: existing.mode || doctor.recommendation.mode,
    enabled: Array.isArray(existing.enabled) ? existing.enabled : doctor.recommendation.enabled,
    skipped: existing.skipped || doctor.recommendation.skipped,
    counters: existing.counters || {},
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
  for (const rel of owned) actions.push({ type: 'SKIP-OWNED', relPath: rel });
  const manifestContent = `${JSON.stringify(makeManifestObj(doctor, plan, nextManaged, owned), null, 2)}\n`;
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
    mode: manifest.mode,
    tier: manifest.tier,
    enabled: manifest.enabled,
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
    if (!fs.existsSync(path.join(repo, 'scripts', 'guardrails', 'baselines', 'custom.baseline.txt'))) {
      throw new Error('remove deleted owned baseline without --purge-owned');
    }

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
  const validCmds = new Set(['doctor', 'install', 'upgrade', 'adopt', 'status', 'remove']);
  if (!validCmds.has(cmd)) throw new Error(`Unknown command: ${cmd}`);
  let repo = null;
  const opts = { json: false, dryRun: false, force: false, purgeOwned: false, tier: null, mode: null, enable: [], disable: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--purge-owned') opts.purgeOwned = true;
    else if (a === '--tier') {
      i += 1;
      if (!['lite', 'full'].includes(argv[i])) throw new Error('--tier must be lite or full');
      opts.tier = argv[i];
    } else if (a === '--mode') {
      i += 1;
      if (!['warn', 'enforce'].includes(argv[i])) throw new Error('--mode must be warn or enforce');
      opts.mode = argv[i];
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
      console.log('Usage: node guardrails.mjs <doctor|install|upgrade|adopt|status|remove> [repo] [flags] | --self-test');
      process.exit(0);
    }
    if (cmd === 'self-test') process.exit(runSelfTest());
    if (cmd === 'doctor') {
      const res = runDoctor(repo);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`Repo: ${res.repoRoot} | State: ${res.guardrailsState} | Tier: ${res.recommendation.tier} | Mode: ${res.recommendation.mode}`);
        console.log(`Enabled: ${res.recommendation.enabled.join(', ') || '(none)'}`);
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

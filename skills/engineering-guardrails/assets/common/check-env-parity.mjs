#!/usr/bin/env node
/**
 * Minimal BaselineRatchet starter (`scripts/guardrails/checks/check-env-parity.mjs`).
 * Verifies process.env / import.meta.env keys against .env.example and scans root .env* for secrets.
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
  splitLines,
} from '../check-runner.mjs';

const UNIT_NAME = 'check-env-parity';
const SRC_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const CANDIDATE_SRC_DIRS = ['src', 'app', 'pages', 'lib', 'server', 'api', 'components'];
const MAX_DISCOVERY_DEPTH = 3;
const ENV_DECL_RE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/;
const ENV_REF_RE = /\b(?:process\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]*)\b/g;
const SENSITIVE_ENV_KEY_RE = new RegExp(
  '(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key'
    + '|secret[_-]?key|signing[_-]?key|encrypt(?:ion)?[_-]?key|master[_-]?key)$',
  'i',
);
const STD_RUNTIME_VARS = new Set([
  'NODE_ENV', 'CI', 'PORT', 'HOST', 'HOME', 'PATH', 'PWD', 'TZ', 'DEBUG', 'MODE', 'BASE_URL', 'DEV', 'PROD', 'SSR',
]);

function isGitIgnoredUntracked(securityRoot, relPath) {
  if (!fs.existsSync(path.join(securityRoot, '.git'))) return false;
  const gitRel = normalizePath(relPath);
  const ls = spawnSync('git', ['-C', securityRoot, 'ls-files', '--error-unmatch', '--', gitRel], { stdio: 'ignore' });
  if (ls.status === 0) return false;
  const ci = spawnSync('git', ['-C', securityRoot, 'check-ignore', '-q', '--', gitRel], { stdio: 'ignore' });
  return ci.status === 0;
}

function isSafeRegularFile(filePath, rootReal) {
  if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) return false;
  if (!fs.statSync(filePath).isFile()) return false;
  return isWithinRoot(fs.realpathSync(filePath), rootReal);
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
  if (!fs.existsSync(dirPath) || fs.lstatSync(dirPath).isSymbolicLink()) return;
  if (!fs.statSync(dirPath).isDirectory() || !isWithinRoot(fs.realpathSync(dirPath), rootReal)) return;
  const examplePath = path.join(dirPath, '.env.example');
  if (isSafeRegularFile(examplePath, rootReal)) out.push(path.resolve(dirPath));
  if (depth >= MAX_DISCOVERY_DEPTH) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!DEFAULT_IGNORED_DIRS.has(entry.name)) {
      discoverExampleScopes(path.join(dirPath, entry.name), rootReal, depth + 1, out);
    }
  }
}

function walkSourceFiles(dirPath, rootReal, scopeSet, out) {
  if (!fs.existsSync(dirPath) || fs.lstatSync(dirPath).isSymbolicLink()) return;
  if (!fs.statSync(dirPath).isDirectory()) return;
  if (scopeSet.has(path.resolve(dirPath)) || fs.existsSync(path.join(dirPath, '.env.example'))) return;
  if (!isWithinRoot(fs.realpathSync(dirPath), rootReal)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!DEFAULT_IGNORED_DIRS.has(entry.name)) walkSourceFiles(full, rootReal, scopeSet, out);
    } else if (entry.isFile() && SRC_EXTS.has(path.extname(entry.name)) && isWithinRoot(fs.realpathSync(full), rootReal)) {
      out.push(full);
    }
  }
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

function isPlaintextEnvValue(rawVal) {
  let s = stripEnvComment(rawVal);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  if (!s || /^(\$\{.+\}|<.*>|null|~|true|false|\d+)$/i.test(s)) return false;
  return !/^(changeme|change_me|your_.*|placeholder|example)$/i.test(s);
}

export function scanEnvParity(projectRoot, securityRoot = projectRoot) {
  const normProject = path.resolve(projectRoot);
  const realRoot = fs.realpathSync(securityRoot);
  const violations = [];
  let checkedCount = 0;

  const rootExample = path.join(normProject, '.env.example');
  const rootKeys = isSafeRegularFile(rootExample, realRoot) ? parseDeclaredEnvKeys(rootExample) : new Set();

  const discovered = [];
  discoverExampleScopes(normProject, realRoot, 0, discovered);
  const scopeDirs = Array.from(new Set(discovered)).sort();
  const scopeSet = new Set(scopeDirs);

  for (const scopeDir of scopeDirs) {
    const declared = new Set(rootKeys);
    for (const k of parseDeclaredEnvKeys(path.join(scopeDir, '.env.example'))) declared.add(k);
    const srcFiles = [];
    for (const cand of CANDIDATE_SRC_DIRS) {
      walkSourceFiles(path.join(scopeDir, cand), realRoot, scopeSet, srcFiles);
    }
    srcFiles.sort();
    for (const file of srcFiles) {
      checkedCount += 1;
      const rel = normalizePath(path.relative(securityRoot, file));
      const lines = splitLines(fs.readFileSync(file, 'utf8'));
      for (let i = 0; i < lines.length; i += 1) {
        for (const match of lines[i].matchAll(ENV_REF_RE)) {
          const key = match[1];
          if (!STD_RUNTIME_VARS.has(key) && !declared.has(key)) {
            violations.push({
              ruleId: 'env-missing-example',
              relPath: rel,
              line: i + 1,
              anchor: `env-missing:${key}`,
              message: `Env var '${key}' is missing from .env.example`,
              fix: `Document ${key}= in .env.example`,
            });
          }
        }
      }
    }
  }

  const envDirs = Array.from(new Set([normProject, ...scopeDirs])).sort();
  const scannedEnvFiles = new Set();
  for (const envDir of envDirs) {
    if (!fs.existsSync(envDir) || fs.lstatSync(envDir).isSymbolicLink()) continue;
    for (const name of fs.readdirSync(envDir).sort()) {
      if (!name.startsWith('.env') || /\.(example|sample|template)$/i.test(name)) continue;
      const envFile = path.join(envDir, name);
      if (!isSafeRegularFile(envFile, realRoot)) continue;
      const realEnv = fs.realpathSync(envFile);
      if (scannedEnvFiles.has(realEnv)) continue;
      const rel = normalizePath(path.relative(securityRoot, envFile));
      if (isGitIgnoredUntracked(securityRoot, rel)) continue;
      scannedEnvFiles.add(realEnv);
      checkedCount += 1;
      const lines = splitLines(fs.readFileSync(envFile, 'utf8'));
      for (let i = 0; i < lines.length; i += 1) {
        const m = lines[i].match(ENV_DECL_RE);
        if (!m) continue;
        const key = m[1];
        const val = lines[i].slice(lines[i].indexOf('=') + 1);
        if (SENSITIVE_ENV_KEY_RE.test(key) && isPlaintextEnvValue(val)) {
          violations.push({
            ruleId: 'env-plaintext-secret',
            relPath: rel,
            line: i + 1,
            anchor: `env-secret:${key}`,
            message: `Hardcoded value for sensitive env key '${key}'`,
            fix: `Clear plaintext value for ${key} and inject via runtime env`,
          });
        }
      }
    }
  }
  return { violations, checkedCount };
}

function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-env-parity-'));
  try {
    // 1. Non-git repo: missing env var, plaintext secret, multiset ratchet, pruneResolved, no secret leak
    const basicRepo = path.join(tmpDir, 'basic');
    fs.mkdirSync(path.join(basicRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(basicRepo, '.env.example'), 'VITE_URL=https://example.com\n', 'utf8');
    fs.writeFileSync(path.join(basicRepo, '.env'), 'DB_PASSWORD="super secret 123"\n', 'utf8');
    fs.writeFileSync(
      path.join(basicRepo, 'src', 'app.ts'),
      'export const a = process.env.API_SECRET + process.env.NODE_ENV;\n',
      'utf8',
    );
    const first = scanEnvParity(basicRepo);
    if (first.violations.length !== 2) throw new Error(`Expected 2 violations, got ${first.violations.length}`);

    const baselinePath = path.join(basicRepo, 'baselines', 'check-env-parity.baseline.txt');
    const ratchet = new BaselineRatchet(baselinePath);
    ratchet.writeBaseline(first.violations);
    const saved = fs.readFileSync(baselinePath, 'utf8');
    if (saved.includes('super secret 123')) throw new Error('Baseline leaked secret value');
    if (ratchet.evaluate(first.violations).unbaselined.length !== 0) throw new Error('Baseline evaluation failed');
    if (ratchet.evaluate([...first.violations, first.violations[0]]).unbaselined.length !== 1) {
      throw new Error('Multiset ratchet missed duplicate violation');
    }
    fs.appendFileSync(path.join(basicRepo, '.env.example'), 'API_SECRET=\n', 'utf8');
    const second = scanEnvParity(basicRepo);
    if (ratchet.pruneResolved(second.violations) !== 1 || ratchet.loadList().length !== 1) {
      throw new Error('pruneResolved did not shrink baseline as expected');
    }

    // 2. Real git repo: .gitignore skips untracked .env.local, catches untracked .env.staging and tracked .env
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

    // 3. Monorepo with root inherited keys and non-src app/ dir
    const monoRepo = path.join(tmpDir, 'mono');
    fs.mkdirSync(path.join(monoRepo, 'apps', 'web', 'app'), { recursive: true });
    fs.writeFileSync(path.join(monoRepo, '.env.example'), 'ROOT_SHARED=https://api.example.com\n', 'utf8');
    fs.writeFileSync(path.join(monoRepo, 'apps', 'web', '.env.example'), 'NEXT_PUBLIC_APP=web\n', 'utf8');
    fs.writeFileSync(
      path.join(monoRepo, 'apps', 'web', 'app', 'page.tsx'),
      'export const u = process.env.ROOT_SHARED + process.env.NEXT_PUBLIC_APP + process.env.MISSING_WEB_KEY;\n',
      'utf8',
    );
    const monoScan = scanEnvParity(monoRepo);
    if (monoScan.violations.length !== 1 || monoScan.violations[0].anchor !== 'env-missing:MISSING_WEB_KEY') {
      throw new Error(`Monorepo scan mismatch: ${JSON.stringify(monoScan.violations)}`);
    }

    console.log(`[PASS] ${UNIT_NAME} self-test OK`);
    return 0;
  } catch (err) {
    console.error(`[FAIL] ${UNIT_NAME}-self-test — ${err.message}`);
    return 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
  const { violations, checkedCount } = scanEnvParity(projectRoot, securityRoot);

  if (opts.updateBaseline) {
    ratchet.writeBaseline(violations);
    console.log(`[PASS] ${UNIT_NAME} baseline updated (${violations.length} entries)`);
    process.exit(0);
  }
  if (opts.pruneResolved) ratchet.pruneResolved(violations);

  const { unbaselined, baselinedCount } = ratchet.evaluate(violations);
  for (const v of unbaselined) {
    console.log(formatFail(v.ruleId, v.relPath, v.line, v.message, v.fix));
  }
  if (unbaselined.length > 0) process.exit(1);
  console.log(`[PASS] ${UNIT_NAME} (${checkedCount} items checked, ${baselinedCount} baselined)`);
}

if (process.argv[1] && path.basename(process.argv[1]) === 'check-env-parity.mjs') main();

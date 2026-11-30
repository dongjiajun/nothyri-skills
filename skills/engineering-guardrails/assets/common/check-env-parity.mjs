#!/usr/bin/env node
/**
 * Minimal BaselineRatchet starter (`scripts/guardrails/checks/check-env-parity.mjs`).
 * Verifies process.env / import.meta.env keys against .env.example and scans root .env* for secrets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
const ENV_DECL_RE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/;
const ENV_REF_RE = /\b(?:process\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]*)\b/g;
const SENSITIVE_ENV_KEY_RE = /(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)$/i;
const STD_RUNTIME_VARS = new Set([
  'NODE_ENV', 'CI', 'PORT', 'HOST', 'HOME', 'PATH', 'PWD', 'TZ', 'DEBUG', 'MODE', 'BASE_URL', 'DEV', 'PROD', 'SSR',
]);

function walkSourceFiles(dirPath, rootReal, out) {
  if (!fs.existsSync(dirPath) || fs.lstatSync(dirPath).isSymbolicLink()) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!DEFAULT_IGNORED_DIRS.has(entry.name)) walkSourceFiles(full, rootReal, out);
    } else if (entry.isFile() && SRC_EXTS.has(path.extname(entry.name)) && isWithinRoot(fs.realpathSync(full), rootReal)) {
      out.push(full);
    }
  }
}

function isPlaintextEnvValue(rawVal) {
  let s = rawVal.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  if (!s || /^(\$\{.+\}|<.*>|null|~|true|false|\d+)$/i.test(s)) return false;
  return !/^(changeme|change_me|your_.*|placeholder|example)$/i.test(s);
}

export function scanEnvParity(projectRoot, securityRoot = projectRoot) {
  const realRoot = fs.realpathSync(securityRoot);
  const violations = [];
  let checkedCount = 0;

  const examplePath = path.join(projectRoot, '.env.example');
  if (fs.existsSync(examplePath) && isWithinRoot(fs.realpathSync(examplePath), realRoot)) {
    const declared = new Set();
    for (const line of splitLines(fs.readFileSync(examplePath, 'utf8'))) {
      const m = line.match(ENV_DECL_RE);
      if (m) declared.add(m[1]);
    }
    const srcFiles = [];
    walkSourceFiles(path.join(projectRoot, 'src'), realRoot, srcFiles);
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

  for (const name of fs.readdirSync(projectRoot).sort()) {
    if (!name.startsWith('.env') || /\.(example|sample|template)$/i.test(name)) continue;
    const envFile = path.join(projectRoot, name);
    if (!fs.statSync(envFile).isFile() || !isWithinRoot(fs.realpathSync(envFile), realRoot)) continue;
    checkedCount += 1;
    const rel = normalizePath(path.relative(securityRoot, envFile));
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
  return { violations, checkedCount };
}

function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-env-parity-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.env.example'), 'VITE_URL=https://example.com\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env'), 'DB_PASSWORD="super secret 123"\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), 'export const a = process.env.API_SECRET + process.env.NODE_ENV;\n', 'utf8');
    const first = scanEnvParity(tmpDir);
    if (first.violations.length !== 2) throw new Error(`Expected 2 violations, got ${first.violations.length}`);

    const baselinePath = path.join(tmpDir, 'baselines', 'check-env-parity.baseline.txt');
    const ratchet = new BaselineRatchet(baselinePath);
    ratchet.writeBaseline(first.violations);
    const saved = fs.readFileSync(baselinePath, 'utf8');
    if (saved.includes('super secret 123')) throw new Error('Baseline leaked secret value');
    if (ratchet.evaluate(first.violations).unbaselined.length !== 0) throw new Error('Baseline evaluation failed');
    if (ratchet.evaluate([...first.violations, first.violations[0]]).unbaselined.length !== 1) {
      throw new Error('Multiset ratchet missed duplicate violation');
    }

    fs.appendFileSync(path.join(tmpDir, '.env.example'), 'API_SECRET=\n', 'utf8');
    const second = scanEnvParity(tmpDir);
    if (ratchet.pruneResolved(second.violations) !== 1 || ratchet.loadList().length !== 1) {
      throw new Error('pruneResolved did not shrink baseline as expected');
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

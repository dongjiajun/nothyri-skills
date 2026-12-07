#!/usr/bin/env node
// @guardrails-version 3.1.0
// @guardrails-managed
/** Zero-dependency guardrail runner & helpers for Node >= 18 (`scripts/guardrails/check-runner.mjs`). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHECK_FILE_RE = /^check[-_].+\.mjs$/;
const GOLDEN_PATH_RE = /<!--\s*GUARDRAIL:\s*golden-path=([^\s>]+)\s*-->/g;
const COUNTER_RE = /<!--\s*GUARDRAIL:\s*([a-zA-Z0-9_-]+)=(\d+)\s*-->/g;
const LINK_TITLE_RE = /^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$/;
const SECRET_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const SECRET_URL_RE = /\b([a-z][a-z0-9+.-]{0,15}:\/\/[^/\s:@]{1,128}:)([^\s"<>]+)(@[^\s/"'<>@]+)/gi;
const SECRET_TOKEN_RE = new RegExp(
  '((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}'
    + '|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}'
    + '|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}'
    + '|eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})',
  'g',
);
const SECRET_BEARER_RE = /(\b(?:Authorization\s*[:=]\s*["']?)?Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const SECRET_KV_PREFIX = '(?<![a-z0-9_.-])([a-z0-9_.-]{0,64}(?:password|passwd|secret|token|api[_-]?key'
  + '|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|encrypt(?:ion)?[_-]?key|master[_-]?key))';
const SECRET_DQ_KV_RE = new RegExp(`${SECRET_KV_PREFIX}(["']?\\s*[:=]\\s*)"((?:\\\\.|[^"\\\\\\r\\n])+)"`, 'gi');
const SECRET_SQ_KV_RE = new RegExp(`${SECRET_KV_PREFIX}(["']?\\s*[:=]\\s*)'((?:\\\\.|[^'\\\\\\r\\n])+)'`, 'gi');
const SECRET_UNQUOTED_KV_RE = new RegExp(`${SECRET_KV_PREFIX}(\\s*[:=]\\s*)([^"'\\s,;}\\]]+)`, 'gi');

export const DEFAULT_IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'target', 'build', 'dist', 'out', '.gradle', '.venv', 'venv', '__pycache__',
  '.next', '.nuxt', '.turbo', '.tox', '.nox', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'coverage', 'htmlcov',
]);

export function shouldIgnoreDir(dirName) {
  return DEFAULT_IGNORED_DIRS.has(path.basename(String(dirName)));
}

export function normalizePath(filePath) {
  return String(filePath).replaceAll('\\', '/');
}

export function splitLines(raw) {
  return raw.length === 0 ? [] : raw.replace(/\r?\n$/, '').split(/\r?\n/);
}

export function redactSecrets(text) {
  if (!text) return '';
  return String(text)
    .replace(SECRET_PEM_RE, '<REDACTED_PEM_KEY>')
    .replace(SECRET_URL_RE, '$1<REDACTED>$3')
    .replace(SECRET_TOKEN_RE, '<REDACTED_TOKEN>')
    .replace(SECRET_BEARER_RE, '$1<REDACTED_TOKEN>')
    .replace(SECRET_DQ_KV_RE, '$1$2"<REDACTED>"')
    .replace(SECRET_SQ_KV_RE, "$1$2'<REDACTED>'")
    .replace(SECRET_UNQUOTED_KV_RE, '$1$2<REDACTED>');
}

export function formatFail(ruleId, relPath, line, message, fix) {
  return `[FAIL] ${ruleId} ${normalizePath(relPath)}:${line} — ${redactSecrets(message)} | Fix: ${redactSecrets(fix)}`;
}

export function isWithinRoot(candidatePath, rootPath) {
  let c = path.resolve(candidatePath);
  let r = path.resolve(rootPath);
  if (process.platform === 'win32') {
    c = c.replace(/^\\\\\?\\/, '').toLowerCase();
    r = r.replace(/^\\\\\?\\/, '').toLowerCase();
  }
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export function findGitRoot(startDir, fallbackRoot = startDir) {
  let cur = path.resolve(startDir);
  while (!fs.existsSync(path.join(cur, '.git'))) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(fallbackRoot ?? startDir);
    cur = parent;
  }
  return cur;
}

export function readManifest(securityRoot) {
  if (!securityRoot) return {};
  try {
    const p = path.join(securityRoot, '.guardrails', 'manifest.json');
    if (fs.lstatSync(p).isSymbolicLink() || !isWithinRoot(fs.realpathSync(p), fs.realpathSync(securityRoot))) return {};
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch { return {}; }
}

function updateFenceState(trimmed, fence) {
  const m = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
  if (!fence) {
    return m && !(m[1][0] === '`' && m[2].includes(m[1])) ? { char: m[1][0], len: m[1].length } : null;
  }
  return m && m[1][0] === fence.char && m[1].length >= fence.len && m[2].trim() === '' ? null : fence;
}

function isEscaped(str, idx) {
  let bs = 0;
  for (let i = idx - 1; i >= 0 && str[i] === '\\'; i -= 1) bs += 1;
  return bs % 2 === 1;
}

function findOpeningBracket(line, closeIdx) {
  let depth = 1;
  for (let i = closeIdx - 1; i >= 0; i -= 1) {
    if (isEscaped(line, i)) continue;
    if (line[i] === ']') depth += 1;
    else if (line[i] === '[') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractLinkTargets(line) {
  const out = [];
  for (let pos = 0; pos < line.length;) {
    let j = line.indexOf('](', pos);
    while (j !== -1 && isEscaped(line, j)) j = line.indexOf('](', j + 2);
    if (j === -1) break;
    const openIdx = findOpeningBracket(line, j);
    if (openIdx === -1 || (openIdx > 0 && /[A-Za-z0-9_]/.test(line[openIdx - 1]))) {
      pos = j + 2;
      continue;
    }
    let depth = 1;
    let k = j + 2;
    let quote = '';
    let inAng = false;
    for (; k < line.length && depth > 0; k += 1) {
      const ch = line[k];
      if (ch === '\\') {
        k += 1;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = '';
      } else if (inAng) {
        if (ch === '>') inAng = false;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '<') {
        inAng = true;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
    }
    if (depth === 0) {
      out.push(line.slice(j + 2, k - 1));
      pos = k;
    } else {
      pos = j + 2;
    }
  }
  return out;
}

function cleanTarget(raw) {
  let s = raw.trim();
  if (s.startsWith('<') && s.indexOf('>') > 1) s = s.slice(1, s.indexOf('>')).trim();
  else {
    const m = s.match(LINK_TITLE_RE);
    if (m) s = m[1].trim();
  }
  if (!s || /^(https?:\/\/|mailto:|#)/i.test(s)) return '';
  s = s.split(/[?#]/)[0].trim();
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function makeViolation(ruleId, relPath, line, anchor, message, fix) {
  return {
    ruleId, relPath: normalizePath(relPath), line,
    anchor: redactSecrets(anchor), message: redactSecrets(message), fix: redactSecrets(fix),
  };
}

export function verifyIndexMarkdown(securityRoot, indexFile, countsMap = null) {
  const normRoot = path.resolve(securityRoot);
  const normIdx = path.resolve(indexFile);
  const relIdx = isWithinRoot(normIdx, normRoot)
    ? normalizePath(path.relative(normRoot, normIdx))
    : path.basename(normIdx);

  if (!fs.existsSync(normIdx) || !fs.statSync(normIdx).isFile()) {
    const miss = makeViolation('index-exists', relIdx, 1, 'missing', 'Engineering index not found', 'Create index file');
    return { violations: [miss], checkedCount: 0 };
  }
  const realRoot = fs.realpathSync(normRoot);
  const realIdx = fs.realpathSync(normIdx);
  if (!isWithinRoot(normIdx, normRoot) || !isWithinRoot(realIdx, realRoot)) {
    const esc = makeViolation('index-outside-root', relIdx, 1, 'outside-root', 'Index escapes root', 'Keep inside repo');
    return { violations: [esc], checkedCount: 0 };
  }

  const lines = splitLines(fs.readFileSync(realIdx, 'utf8'));
  const violations = [];
  let checkedCount = 0;
  let fence = null;
  let fenceStart = 0;

  if (lines.length > 120) {
    violations.push(makeViolation('index-line-budget', relIdx, lines.length, 'budget', `Index has ${lines.length} lines (max 120)`, 'Trim <= 120'));
  }
  for (let i = 0; i < lines.length; i += 1) {
    const ln = i + 1;
    const rawLine = lines[i];
    const nextFence = updateFenceState(rawLine.trim(), fence);
    if (!fence && nextFence) { fence = nextFence; fenceStart = ln; continue; }
    if (fence) { fence = nextFence; continue; }
    const cleanedLine = rawLine.replace(/`[^`\r\n]+`/g, '');
    for (const gp of cleanedLine.matchAll(GOLDEN_PATH_RE)) {
      checkedCount += 1;
      const rel = gp[1].trim();
      let ok = false;
      try {
        const res = path.resolve(normRoot, rel);
        if (isWithinRoot(res, normRoot) && fs.existsSync(res) && fs.statSync(res).isFile()) {
          const real = fs.realpathSync(res);
          ok = isWithinRoot(real, realRoot) && fs.readFileSync(real).toString('latin1').trim().length > 0;
        }
      } catch { ok = false; }
      if (!ok) violations.push(makeViolation('index-golden-path', relIdx, ln, `gp:${rel}`, `Golden path invalid: ${rel}`, 'Fix golden-path'));
    }
    for (const rawT of extractLinkTargets(cleanedLine)) {
      const target = cleanTarget(rawT);
      if (!target) continue;
      checkedCount += 1;
      let ok = false;
      try {
        const res = path.resolve(path.dirname(normIdx), target);
        ok = isWithinRoot(res, normRoot) && fs.existsSync(res) && isWithinRoot(fs.realpathSync(res), realRoot);
      } catch { ok = false; }
      if (!ok) violations.push(makeViolation('index-broken-link', relIdx, ln, `link:${target}`, `Broken/escaped link: ${rawT.trim()}`, 'Fix link'));
    }
    if (countsMap !== null) {
      for (const cm of cleanedLine.matchAll(COUNTER_RE)) {
        checkedCount += 1;
        const key = cm[1];
        const declared = Number(cm[2]);
        if (!Object.hasOwn(countsMap, key)) {
          violations.push(makeViolation('index-unknown-counter', relIdx, ln, `cnt:${key}`, `Unknown counter '${key}'`, 'Register or remove'));
        } else if (declared !== countsMap[key]) {
          violations.push(makeViolation('index-counter-drift', relIdx, ln, `cnt:${key}`, `Counter '${key}' is ${declared}, actual ${countsMap[key]}`, `Set ${key}=${countsMap[key]}`));
        }
      }
    }
  }
  if (fence) violations.push(makeViolation('index-unclosed-fence', relIdx, fenceStart, 'fence', `Unclosed fence at line ${fenceStart}`, 'Close code fence'));
  if (checkedCount === 0 && violations.length === 0) violations.push(makeViolation('index-empty-checks', relIdx, 1, 'empty', 'Index has 0 verifiable items', 'Add links or golden-path'));
  return { violations, checkedCount };
}

export function parseCliArgs(
  argv = process.argv.slice(2),
  { allowRunnerFlags = true, allowBaselineFlags = true } = {},
) {
  const opts = { selfTest: false, updateBaseline: false, pruneResolved: false, fix: false, warn: false, enforce: false, only: null, checksDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--update-baseline' && allowBaselineFlags) opts.updateBaseline = true;
    else if (arg === '--prune-resolved' && allowBaselineFlags) opts.pruneResolved = true;
    else if (arg === '--fix' && allowBaselineFlags) opts.fix = true;
    else if (arg === '--warn' && allowRunnerFlags) opts.warn = true;
    else if (arg === '--enforce' && allowRunnerFlags) opts.enforce = true;
    else if (arg === '--only' && allowRunnerFlags) {
      if (++i >= argv.length) throw new Error('--only requires value');
      opts.only = argv[i];
    } else if (arg === '--checks-dir' && allowRunnerFlags) {
      if (++i >= argv.length) throw new Error('--checks-dir requires path');
      opts.checksDir = path.resolve(argv[i]);
    } else throw new Error(`Unsupported or unknown argument: ${arg}`);
  }
  if (opts.warn && opts.enforce) throw new Error('--warn and --enforce cannot be used together');
  return opts;
}

export class BaselineRatchet {
  constructor(baselineFile) {
    this.baselineFile = baselineFile;
  }

  static fingerprint(v) {
    return `${v.ruleId}|${normalizePath(v.relPath)}|${redactSecrets(v.anchor)}`;
  }

  loadList() {
    if (!fs.existsSync(this.baselineFile)) return [];
    return splitLines(fs.readFileSync(this.baselineFile, 'utf8'))
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  }

  writeBaseline(violations) {
    const sorted = violations.map(BaselineRatchet.fingerprint).sort();
    fs.mkdirSync(path.dirname(this.baselineFile), { recursive: true });
    fs.writeFileSync(this.baselineFile, sorted.length ? `${sorted.join('\n')}\n` : '', 'utf8');
  }

  pruneResolved(currentViolations) {
    const existing = this.loadList();
    const curCounts = new Map();
    const kept = [];
    for (const v of currentViolations) {
      const fp = BaselineRatchet.fingerprint(v);
      curCounts.set(fp, (curCounts.get(fp) || 0) + 1);
    }
    for (const fp of existing) {
      const rem = curCounts.get(fp) || 0;
      if (rem > 0) {
        kept.push(fp);
        curCounts.set(fp, rem - 1);
      }
    }
    if (kept.length !== existing.length && fs.existsSync(this.baselineFile)) {
      fs.writeFileSync(this.baselineFile, kept.length ? `${kept.sort().join('\n')}\n` : '', 'utf8');
    }
    return existing.length - kept.length;
  }

  evaluate(violations) {
    const baseCounts = new Map();
    const unbaselined = [];
    for (const fp of this.loadList()) baseCounts.set(fp, (baseCounts.get(fp) || 0) + 1);
    let baselinedCount = 0;
    let resolvedCount = 0;
    for (const v of violations) {
      const fp = BaselineRatchet.fingerprint(v);
      const rem = baseCounts.get(fp) || 0;
      if (rem > 0) {
        baselinedCount += 1;
        baseCounts.set(fp, rem - 1);
      } else {
        unbaselined.push(v);
      }
    }
    for (const rem of baseCounts.values()) resolvedCount += rem;
    return { unbaselined, baselinedCount, resolvedCount };
  }
}

export function discoverChecks(checksDir, onlyFilter = null, securityRoot = null) {
  if (!fs.existsSync(checksDir)) return [];
  if (fs.lstatSync(checksDir).isSymbolicLink()) {
    throw new Error(`Checks directory cannot be a symlink: ${normalizePath(checksDir)}`);
  }
  const realDir = fs.realpathSync(checksDir);
  if (securityRoot !== null && !isWithinRoot(realDir, fs.realpathSync(securityRoot))) {
    throw new Error(`Checks directory escapes root: ${normalizePath(checksDir)}`);
  }
  return fs.readdirSync(checksDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.isSymbolicLink() && !e.name.startsWith('_') && !e.name.startsWith('.') && CHECK_FILE_RE.test(e.name))
    .map((e) => e.name)
    .filter((n) => (onlyFilter == null || n.includes(onlyFilter)) && isWithinRoot(fs.realpathSync(path.join(checksDir, n)), realDir))
    .sort()
    .map((n) => path.join(checksDir, n));
}

export function runChecks(checkFiles, forwardedArgs = [], { capture = false, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    let idx = 0;
    let finalCode = 0;
    const outputs = [];
    const next = () => {
      if (idx >= checkFiles.length) return resolve({ code: finalCode, output: outputs.join('') });
      const file = checkFiles[idx];
      idx += 1;
      let timedOut = false;
      const child = spawn(process.execPath, [file, ...forwardedArgs], {
        detached: process.platform !== 'win32',
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      });
      if (capture) {
        child.stdout.on('data', (d) => outputs.push(d.toString('utf8')));
        child.stderr.on('data', (d) => outputs.push(d.toString('utf8')));
      }
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid != null) {
          if (process.platform === 'win32') {
            spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', timeout: 5000 });
          } else {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
          }
        }
        try { child.kill('SIGKILL'); } catch { /* exited */ }
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        outputs.push(err.message);
        resolve({ code: 2, output: outputs.join('') });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          console.error(`[ERROR] Check timed out after ${timeoutMs / 1000}s: ${path.basename(file)}`);
          return resolve({ code: 2, output: outputs.join('') });
        }
        if (code === 2 || code == null) return resolve({ code: 2, output: outputs.join('') });
        if (code !== 0) finalCode = 1;
        next();
      });
    };
    next();
  });
}

async function runInternalSelfTest() {
  if (!parseCliArgs(['--enforce']).enforce) throw new Error('CLI --enforce parse failed');
  if (!redactSecrets('password=abc123').includes('<REDACTED>')) throw new Error('Smoke redaction failed');
  // guardrails:selftest-full-start
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-runner-mjs-'));
  try {
    const [oa, st, gg, gh, aw, jw, hdr, ftr] = [
      'sk' + '-proj-' + '0'.repeat(20), 'sk' + '_live_' + '1'.repeat(24), 'AIza' + 'Sy' + '2'.repeat(33),
      'github' + '_pat_' + '3'.repeat(20), 'ASIA' + '4'.repeat(16), 'eyJ' + 'hbGciOiJIUzI1NiJ9.payload123.sig456',
      '-----BEGIN ', '-----END ',
    ];
    const sampleSecrets = [
      'db_password="my secret pass"', "api_key: 'x y'", '{"secret": "k1,k2"}',
      '{"password": "my \\"secret\\" pass"}', 'SIGNING_KEY=topsecretvalue123',
      `Authorization: Bearer ${jw}`, `openai=${oa}`, `stripe=${st}`, `gkey=${gg}`, `gh=${gh}`, `aws=${aw}`,
      'url=mysql://root:s3cr3t@localhost/app', 'url2=postgres://user:p@ssw0rd@db.example.com/app',
      `${hdr}RSA PRIVATE KEY-----\nMIIEow\n${ftr}RSA PRIVATE KEY-----`,
      `${hdr}PGP PRIVATE KEY BLOCK-----\npgpBodyData\n${ftr}PGP PRIVATE KEY BLOCK-----`,
    ].join('\n');
    const redacted = redactSecrets(sampleSecrets);
    const leaks = ['my secret pass', 'x y', 'k1,k2', '\\"secret\\"', 'topsecretvalue123', 'payload123',
      oa, st, gg, gh, aw, 's3cr3t', 'p@ssw0rd', 'MIIEow', 'pgpBodyData'];
    for (const leak of leaks) {
      if (redacted.includes(leak)) throw new Error(`Redaction leaked: ${leak}`);
    }
    if (!redacted.includes('@db.example.com/app')) throw new Error('URL host corrupted');
    const t0 = Date.now();
    const redosOut = redactSecrets(`${'a'.repeat(20000)}password="unclosed`);
    if (Date.now() - t0 >= 500 || !redosOut.endsWith('password="unclosed')) throw new Error('ReDoS check failed');
    const ratchet = new BaselineRatchet(path.join(tmpDir, 'b.txt'));
    const v1 = makeViolation('r', 'a.ts', 1, 'anchor', 'm', 'f');
    ratchet.writeBaseline([v1]);
    if (ratchet.evaluate([v1, v1]).unbaselined.length !== 1) throw new Error('Multiset duplicate leak');
    fs.appendFileSync(ratchet.baselineFile, '# keep\n', 'utf8');
    if (ratchet.pruneResolved([v1]) !== 0 || !fs.readFileSync(ratchet.baselineFile, 'utf8').includes('# keep')) {
      throw new Error('pruneResolved wrote when 0 resolved');
    }
    ratchet.pruneResolved([]);
    if (ratchet.loadList().length !== 0) throw new Error('pruneResolved failed');

    const repo = path.join(tmpDir, 'repo');
    const idx = path.join(repo, 'docs', 'index.md');
    const checksDir = path.join(tmpDir, 'checks');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(idx, '<!-- empty -->\n', 'utf8');
    if (verifyIndexMarkdown(repo, idx, {}).violations[0]?.ruleId !== 'index-empty-checks') {
      throw new Error('Empty index should fail');
    }
    const nestedLine = '[![b](../a.ts "step 1)")](../a.ts) `<!-- GUARDRAIL: typo=1 -->`';
    const okDoc = `${Array(116).fill('line').join('\n')}\n${nestedLine}\n`
      + '<!-- GUARDRAIL: golden-path=a.ts -->\n<!-- GUARDRAIL: ok=1 -->\n';
    fs.writeFileSync(idx, okDoc, 'utf8');
    if (verifyIndexMarkdown(repo, idx, { ok: 1 }).violations.length !== 0) {
      throw new Error('120-line / nested link failed');
    }
    if (verifyIndexMarkdown(repo, idx, {}).violations[0].ruleId !== 'index-unknown-counter') {
      throw new Error('Unknown counter should fail');
    }
    if (findGitRoot(path.join(repo, 'docs'), repo) !== path.resolve(repo)) throw new Error('findGitRoot fallback failed');
    if (Object.keys(readManifest(repo)).length !== 0) throw new Error('Missing manifest must return {}');
    fs.mkdirSync(path.join(repo, '.guardrails'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.guardrails', 'manifest.json'), '{bad', 'utf8');
    if (Object.keys(readManifest(repo)).length !== 0) throw new Error('Invalid manifest must return {}');
    fs.writeFileSync(path.join(repo, '.guardrails', 'manifest.json'), '{"mode":"warn"}', 'utf8');
    if (readManifest(repo).mode !== 'warn') throw new Error('Valid manifest read failed');
    const cli = parseCliArgs(['--fix', '--warn']);
    if (!cli.fix || !cli.warn) throw new Error('CLI --fix/--warn parse failed');
    fs.mkdirSync(checksDir);
    fs.writeFileSync(path.join(checksDir, 'check-pass.mjs'), "console.log('[PASS] ok');\n", 'utf8');
    if ((await runChecks(discoverChecks(checksDir), [])).code !== 0) throw new Error('Run failed');
  } catch (err) {
    console.error(`[FAIL] check-runner.mjs self-test — ${err.message}`);
    return 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  // guardrails:selftest-full-end
  console.log('[PASS] check-runner.mjs internal self-test verified');
  return 0;
}

async function main() {
  let opts;
  try { opts = parseCliArgs(process.argv.slice(2)); } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(2);
  }
  const runnerDir = path.dirname(fileURLToPath(import.meta.url));
  const checksDir = opts.checksDir ?? path.join(runnerDir, 'checks');
  const defaultRoot = findGitRoot(runnerDir, path.resolve(runnerDir, '..', '..'));
  const securityRoot = opts.checksDir ? null : defaultRoot;
  try {
    if (opts.selfTest) {
      if ((await runInternalSelfTest()) !== 0) process.exit(1);
      if (!fs.existsSync(checksDir)) { console.log('[PASS] check-runner.mjs self-test OK (0 child checks)'); process.exit(0); }
      const children = discoverChecks(checksDir, opts.only, securityRoot);
      if (children.length === 0) { console.error('[ERROR] 0 child checks matched'); process.exit(2); }
      const res = await runChecks(children, ['--self-test']);
      if (res.code === 0) console.log(`[PASS] check-runner.mjs self-test OK (${children.length} child checks)`);
      process.exit(res.code);
    }
    if (!fs.existsSync(checksDir)) { console.error(`[ERROR] Checks dir missing: ${normalizePath(checksDir)}`); process.exit(2); }
    const checks = discoverChecks(checksDir, opts.only, securityRoot);
    if (checks.length === 0) { console.error('[ERROR] 0 checks matched'); process.exit(2); }
    const forwarded = [
      ...(opts.updateBaseline ? ['--update-baseline'] : []),
      ...(opts.pruneResolved ? ['--prune-resolved'] : []),
      ...(opts.fix ? ['--fix'] : []),
    ];
    const res = await runChecks(checks, forwarded);
    if (res.code === 0) console.log(`[PASS] check-runner.mjs (${checks.length} check(s) passed)`);
    else if (res.code === 1 && !opts.enforce && (opts.warn || readManifest(securityRoot ?? defaultRoot).mode === 'warn')) {
      console.log('[WARN] guardrails running in warn mode (violations reported, exit 0)');
      process.exit(0);
    }
    process.exit(res.code);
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
    if (process.platform === 'win32') { entry = entry.toLowerCase(); self = self.toLowerCase(); }
    return entry === self;
  } catch { return false; }
}

if (isMainModule(import.meta.url)) main();

#!/usr/bin/env node
// @guardrails-version 3.1.0
// @guardrails-managed
/**
 * Starter unit verifying engineering-index.md links, golden paths, and optional counters.
 * Copy into target repo as `scripts/guardrails/checks/check-index-sync.mjs`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_IGNORED_DIRS,
  findGitRoot,
  formatFail,
  isWithinRoot,
  normalizePath,
  parseCliArgs,
  readManifest,
  verifyIndexMarkdown,
} from '../check-runner.mjs';

const UNIT_NAME = 'check-index-sync';
const COUNTER_EDIT_RE = /<!--(\s*GUARDRAIL:\s*)([a-zA-Z0-9_-]+)=(\d+)(\s*)-->/g;

function resolveIndexFile(repoRoot) {
  const docsIdx = path.join(repoRoot, 'docs', 'ai-context', 'engineering-index.md');
  return fs.existsSync(docsIdx) ? docsIdx : path.join(repoRoot, 'scripts', 'guardrails', 'engineering-index.md');
}

function compileGlob(pattern) {
  const p = normalizePath(String(pattern || '').trim()).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!p || p.split('/').includes('..')) return null;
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

function walkRepoFiles(securityRoot) {
  const files = [];
  if (!securityRoot || !fs.existsSync(securityRoot) || fs.lstatSync(securityRoot).isSymbolicLink()) return files;
  const realRoot = fs.realpathSync(securityRoot);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRS.has(entry.name) && isWithinRoot(fs.realpathSync(full), realRoot)) walk(full);
      } else if (entry.isFile() && isWithinRoot(fs.realpathSync(full), realRoot)) {
        files.push(normalizePath(path.relative(securityRoot, full)));
      }
    }
  };
  walk(securityRoot);
  return files;
}

export function resolveManifestCounters(securityRoot) {
  const raw = readManifest(securityRoot).counters;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const compiled = [];
  for (const [key, pattern] of Object.entries(raw)) {
    if (typeof pattern === 'string' && pattern.trim()) {
      const rx = compileGlob(pattern);
      compiled.push([key, rx]);
    }
  }
  if (compiled.length === 0) return {};
  const files = walkRepoFiles(securityRoot);
  const counts = {};
  for (const [key, rx] of compiled) {
    counts[key] = rx ? files.filter((f) => rx.test(f)).length : 0;
  }
  return counts;
}

function updateFenceState(trimmed, fence) {
  const m = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
  if (!fence) return m && !(m[1][0] === '`' && m[2].includes(m[1])) ? { char: m[1][0], len: m[1].length } : null;
  return m && m[1][0] === fence.char && m[1].length >= fence.len && m[2].trim() === '' ? null : fence;
}

export function fixIndexCounters(securityRoot, indexFile, countsMap) {
  const normRoot = path.resolve(securityRoot);
  const normIdx = path.resolve(indexFile);
  if (!fs.existsSync(normIdx) || fs.lstatSync(normIdx).isSymbolicLink() || !fs.statSync(normIdx).isFile()) return 0;
  const realRoot = fs.realpathSync(normRoot);
  const realIdx = fs.realpathSync(normIdx);
  if (!isWithinRoot(normIdx, normRoot) || !isWithinRoot(realIdx, realRoot)) return 0;

  const raw = fs.readFileSync(realIdx, 'utf8');
  const parts = raw.split(/(\r?\n)/);
  let fence = null;
  let updated = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const nextFence = updateFenceState(line.trim(), fence);
    if (!fence && nextFence) { fence = nextFence; continue; }
    if (fence) { fence = nextFence; continue; }
    const segs = line.split(/(`[^`\r\n]+`)/);
    for (let j = 0; j < segs.length; j += 2) {
      segs[j] = segs[j].replace(COUNTER_EDIT_RE, (full, pre, key, oldVal, post) => {
        if (!Object.hasOwn(countsMap, key) || Number(oldVal) === countsMap[key]) return full;
        updated += 1;
        return `<!--${pre}${key}=${countsMap[key]}${post}-->`;
      });
    }
    parts[i] = segs.join('');
  }
  if (updated > 0) fs.writeFileSync(realIdx, parts.join(''), 'utf8');
  return updated;
}

function runSelfTest() {
  if (!compileGlob('src/**/*.ts').test('src/a.ts')) throw new Error('compileGlob smoke check failed');
  if (!parseCliArgs(['--fix'], { allowRunnerFlags: false, allowBaselineFlags: true }).fix) {
    throw new Error('parseCliArgs --fix smoke check failed');
  }
  // guardrails:selftest-full-start
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-index-sync-mjs-'));
  try {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(repo, 'docs', 'ai-context'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'Sample.ts'), 'export const x = 1;\n', 'utf8');
    const idx = path.join(repo, 'docs', 'ai-context', 'engineering-index.md');

    fs.writeFileSync(
      idx,
      '# Index\n[Sample](../../src/Sample.ts)\n'
        + '<!-- GUARDRAIL: golden-path=src/Sample.ts -->\n<!-- GUARDRAIL: modules=1 -->\n',
      'utf8',
    );
    if (verifyIndexMarkdown(repo, idx, { modules: 1 }).violations.length !== 0) {
      throw new Error('Expected 0 violations on valid index');
    }

    fs.writeFileSync(idx, '# Index\n[Missing](./missing.md)\n<!-- GUARDRAIL: typo=1 -->\n```md\n', 'utf8');
    if (verifyIndexMarkdown(repo, idx, { modules: 1 }).violations.length !== 3) {
      throw new Error('Expected 3 violations (broken link + unknown counter + unclosed fence)');
    }

    fs.writeFileSync(idx, '# Empty\n', 'utf8');
    if (verifyIndexMarkdown(repo, idx, {}).violations[0]?.ruleId !== 'index-empty-checks') {
      throw new Error('Expected empty index to fail with index-empty-checks');
    }

    const outsideIdx = path.join(tmpDir, 'outside-index.md');
    fs.writeFileSync(outsideIdx, '# Outside\n[Sample](repo/src/Sample.ts)\n', 'utf8');
    if (verifyIndexMarkdown(repo, outsideIdx, {}).violations[0]?.ruleId !== 'index-outside-root') {
      throw new Error('Expected index outside root to fail with index-outside-root');
    }

    // Manifest glob counters + --fix (respecting code fences & inline backticks)
    fs.mkdirSync(path.join(repo, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'nested', 'Extra.ts'), 'export const y = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'a1.js'), 'export const z = 3;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'Ign.ts'), 'export const ig = 0;\n', 'utf8');
    fs.mkdirSync(path.join(repo, '.guardrails'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.guardrails', 'manifest.json'),
      JSON.stringify({ counters: { modules: 'src/**/*.ts', js_one: 'src/a?.js' } }),
      'utf8',
    );
    const counts = resolveManifestCounters(repo);
    if (counts.modules !== 2 || counts.js_one !== 1) {
      throw new Error(`Unexpected manifest counter counts: ${JSON.stringify(counts)}`);
    }
    fs.writeFileSync(
      idx,
      '# Index\n[Sample](../../src/Sample.ts)\n'
        + '<!-- GUARDRAIL: modules=99 --> `<!-- GUARDRAIL: modules=88 -->`\n'
        + '```md\n<!-- GUARDRAIL: modules=77 -->\n```\n'
        + '<!-- GUARDRAIL: js_one=0 -->\n',
      'utf8',
    );
    const fixedCount = fixIndexCounters(repo, idx, counts);
    if (fixedCount !== 2) throw new Error(`Expected 2 fixed counters, got ${fixedCount}`);
    const fixedText = fs.readFileSync(idx, 'utf8');
    if (!fixedText.includes('`<!-- GUARDRAIL: modules=88 -->`') || !fixedText.includes('<!-- GUARDRAIL: modules=77 -->')) {
      throw new Error('fixIndexCounters mutated inline backtick or fenced block');
    }
    if (verifyIndexMarkdown(repo, idx, counts).violations.length !== 0) {
      throw new Error('Expected 0 violations after fixIndexCounters');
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
  const indexFile = resolveIndexFile(projectRoot);

  const counters = resolveManifestCounters(securityRoot);
  let { violations, checkedCount } = verifyIndexMarkdown(securityRoot, indexFile, counters);
  if (opts.fix) {
    const updated = fixIndexCounters(securityRoot, indexFile, counters);
    if (updated > 0) {
      console.log(`[FIXED] Updated ${updated} counter(s)`);
      ({ violations, checkedCount } = verifyIndexMarkdown(securityRoot, indexFile, counters));
    }
  }
  for (const v of violations) {
    const fixMsg = v.ruleId === 'index-counter-drift'
      ? `${v.fix}; Run: node scripts/guardrails/check-runner.mjs --fix`
      : v.fix;
    console.log(formatFail(v.ruleId, v.relPath, v.line, v.message, fixMsg));
  }
  if (violations.length > 0) process.exit(1);
  console.log(`[PASS] ${UNIT_NAME} (${checkedCount} items checked)`);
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

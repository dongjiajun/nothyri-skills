#!/usr/bin/env node
// @guardrails-version 2.0
/**
 * Starter unit verifying engineering-index.md links, golden paths, and optional counters.
 * Copy into target repo as `scripts/guardrails/checks/check-index-sync.mjs`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findGitRoot, formatFail, parseCliArgs, verifyIndexMarkdown } from '../check-runner.mjs';

const UNIT_NAME = 'check-index-sync';

function resolveIndexFile(repoRoot) {
  const docsIdx = path.join(repoRoot, 'docs', 'ai-context', 'engineering-index.md');
  return fs.existsSync(docsIdx) ? docsIdx : path.join(repoRoot, 'scripts', 'guardrails', 'engineering-index.md');
}

function runSelfTest() {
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
  const indexFile = resolveIndexFile(projectRoot);

  // Register project-specific counters here as { key: computeCount() } when adding <!-- GUARDRAIL: key=N -->
  const counters = {};
  const { violations, checkedCount } = verifyIndexMarkdown(securityRoot, indexFile, counters);
  for (const v of violations) {
    console.log(formatFail(v.ruleId, v.relPath, v.line, v.message, v.fix));
  }
  if (violations.length > 0) process.exit(1);
  console.log(`[PASS] ${UNIT_NAME} (${checkedCount} items checked)`);
}

main();

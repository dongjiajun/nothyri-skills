# Engineering Guardrails 核心协议（v3.0）

定义确定性脚手架 [`guardrails.mjs`](../assets/tools/guardrails.mjs)、`.guardrails/manifest.json` 资产隔离、Runner/检查单元 CLI 契约、去重原则、索引规范与安全回滚标准。

## 1. 确定性脚手架 CLI（`assets/tools/guardrails.mjs`）

在 Skill 目录运行（绝不拷贝到目标仓）；无 Node >= 18 时改用 [`manual.md`](./manual.md)：
- `doctor <repo> [--json]`：只读探测技术栈、workspaces、既有工具（`docsCheck`/`versionSync`/`eslintRestrictedImports`/密钥/Java 静态工具）、护栏状态（`none`/`legacy`/`v3`）、冲突与去重推荐。
- `install <repo> [--dry-run] [--tier lite|full] [--mode warn|enforce] [--enable a,b] [--disable c,d]`：写入托管文件与 `.guardrails/manifest.json`。
- `adopt <repo> [--dry-run] [--mode warn|enforce]`：接管旧版护栏，清理退役重复文件（如旧 `RepoGuardrailTest.java`），将既有基线/白名单/自定义脚本与索引记入 `owned`。
- `upgrade <repo> [--dry-run] [--force]`：比对 `managed` SHA-256；手改托管文件默认保留（`[KEEP-MODIFIED]`），`--force` 覆盖。
- `status <repo> [--json]`：盘点版本、模式及 `managed` 漂移/缺失状态。
- `remove <repo> [--dry-run] [--purge-owned]`：默认仅删 `managed` 与 `.guardrails/manifest.json`，不触碰 `owned`。

## 2. `.guardrails/manifest.json` 与资产隔离

```json
{
  "skillVersion": "3.0.0",
  "tier": "full",
  "mode": "warn",
  "enabled": ["index", "env", "java-config", "java-migration", "java-arch"],
  "skipped": [{ "id": "java-index", "reason": "covered by root runner index check" }],
  "managed": { "scripts/guardrails/check-runner.mjs": "<sha256>" },
  "owned": ["scripts/guardrails/baselines/**", "docs/ai-context/engineering-index.md"],
  "counters": {}
}
```

- **托管 vs 自有**：所有托管脚本/模板顶部携带 `@guardrails-version 3.0.0` 与 `@guardrails-managed`；项目自有资产（`baselines/**`、`guardrails-*`、`guardrails-archunit-store/**`、自定义 `check-project-*`/`ProjectGuardrailTest.java`、工程索引）归属 `owned`，升级或默认卸载**永不覆盖或删除**。
- **`warn` vs `enforce`**：`mode: "warn"` 或 CLI `--warn` 下，规则违规打印 `[WARN]` 并退出 `0`；运行时错误、超时或 `0 checked` 仍退出 `2`。

## 3. 同类检查全仓只实现一次（One-Check-One-Owner）

| 能力域 | 单一归属策略 |
|---|---|
| 工程索引同步 | 混合仓由根部 Node/Python Runner 唯一持有 `index`，**跳过 `java-index`**；仅纯 Java 仓启用 `IndexGuardrailTest` |
| 文档链接/计数 | 已有 `docsCheck`（如 `DOCS-CHECK`）时复用其范围，`index` 聚焦 Golden Path，不新增冲突计数哨兵 |
| 契约/版本同步 | 已有 `versionSync` 脚本时跳过 `contract-version` |
| 依赖边界 | 已有成熟 ESLint `no-restricted-imports` / `import-linter` / ArchUnit 时直接复用扩展 |

## 4. 根部 Runner CLI、脱敏与基线契约

- **模板配对**：Node >= 18 用 [`check-runner.mjs`](../assets/common/check-runner.mjs) + [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) + [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs)；Python >= 3.8 用 [`check_runner.py`](../assets/common/check_runner.py) + [`check_index_sync.py`](../assets/common/check_index_sync.py) + [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py)（全仓根部唯一一套，禁跨子包重复拷贝）。
- **Runner 参数**：支持无参默认校验（`0` 过 / `1` 违 / `2` 错或超时或 `0 checked`）、`--self-test`、`--only`、`--checks-dir`、`--warn`、`--fix`（安全自愈：对齐已注册计数器、修剪已解决基线、追加未归档迁移校验和，**不篡改已归档哈希或冻结新违规**）、`--prune-resolved`、`--update-baseline`（仅限首次引入新单元）。
- **安全与脱敏**：`gitRoot` 为实路径越界边界；禁软链 `checks/`；`30s` 超时杀子进程树；`redactSecrets` 机械抹除密钥、`Bearer`、URL 密码与 PEM；`.env*` 采用 3 态 Git 过滤（已追踪或未忽略必扫）；多重集基线按 `<rule-id>|<slash/rel/path>|<stable-anchor>` 匹配。

## 5. 受检工程索引（`engineering-index.md`）与 `AGENTS.md` 合并策略

- **索引落点与预算**：优先 `docs/ai-context/engineering-index.md`（或 `scripts/guardrails/engineering-index.md`），严格 `<= 120` 行；`golden-path=<rel>` 相对仓根，普通 `[文](link)` 相对索引所在目录；**严禁出现本机绝对路径**。
- **计数器默认关闭**：`manifest.json` 默认 `"counters": {}`；仅当确需受管统计时显式注册 `{"<key>": "<glob>"}`，未注册计数哨兵必报错。

```markdown
<!-- minimal engineering-index.md skeleton -->
# Engineering Context Index
- Core Entry: [App Entry](../../src/app.ts) <!-- GUARDRAIL: golden-path=src/app.ts -->
- Gate: run `node scripts/guardrails/check-runner.mjs` before commit.
```

- **合并式 `AGENTS.md` 注入**：跟随目标文件既有语言（中/英）；若已有验证/命令表（Verification / Checks / 校验命令），幂等追加一行并保留原有结构；仅当无验证表时才追加 `<= 30` 行 `<!-- BEGIN engineering-guardrails -->` ... `<!-- END engineering-guardrails -->` 定界块；若存在 `CLAUDE.md` / `GEMINI.md`，仅末尾补单行指针。禁写本机绝对路径、no-op 负向句或特定 harness 术语。

```markdown
<!-- BEGIN engineering-guardrails (fallback when no verification table exists) -->
- Engineering Index: [engineering-index.md](docs/ai-context/engineering-index.md)
- Guardrails Check: `<local verify cmd>` (fix safe drift: `<--fix cmd>`)
<!-- END engineering-guardrails -->
```

## 6. 安全回滚与核验单 7 项

- **回滚禁令**：严禁 `git checkout -- .`、`git restore .`、`git reset --hard` 或 `git clean`；优先运行 `node <skill>/assets/tools/guardrails.mjs remove <repo>`（或精确删除清单文件并移除 `[engineering-guardrails]` 行/定界块与 `"guardrails"` script）。
- **核验单 7 项**：① 准入态位、档位/模式与事前脏工作区快照；② 业务/生产 `git diff=0` 证明；③ `managed` 与 `owned` 落盘清单；④ 去重裁决与存量挂载清单；⑤ `--self-test` / 原生测试、默认校验与原测试前后对比；⑥ 人工挑选的 Golden Path 说明；⑦ 精确无损回滚/卸载命令。

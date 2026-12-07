# Engineering Guardrails 核心协议（v3.1）

定义确定性脚手架 [`guardrails.mjs`](../assets/tools/guardrails.mjs)、`.guardrails/manifest.json` 资产隔离、执行通道、密管分流、Anchor/Hook 双向管理与安全回滚标准。

## 1. 确定性脚手架 CLI（`assets/tools/guardrails.mjs`）

在 Skill 目录运行（绝不拷贝到目标仓）；无 Node >= 18 时改用 [`manual.md`](./manual.md)：
- `doctor <repo> [--json]`：只读探测技术栈（含 Go/Rust/.NET、Gradle `libs.versions.toml`、嵌套 Maven `<modules>`）、Java 公共 `rootPackage`、多应用冲突（`MULTI_APP_JAVA_REPO`）、CI 既有测试、跨语言密文形态（Java 配置 + Python `config/*.yml|toml|ini` + `.env*`）与推荐 `channel` / `localVerifyCommand`。
- `install <repo> [--dry-run] [--channel local|existing-test|ci] [--runner auto|java|node|python] [--tier lite|full] [--mode warn|enforce] [--safe-secret-pattern <re>] [--enable a,b] [--disable c,d] [--no-anchors] [--install-git-hook] [--include-full-selftest]`：落盘精简托管文件、owned `archunit.properties`（启用 `java-arch` 时）、`.guardrails/manifest.json` 与锚点指针。
- `adopt <repo> [...]`：接管旧版护栏，清理 `RepoGuardrailTest.java` 等退役重复文件，保留 `owned` 与既有 `secretSafePatterns`。
- `upgrade <repo> [--dry-run] [--force] [--channel ...] [--tier ...] [--mode ...] [--runner ...] [--enable ...] [--disable ...] [--safe-secret-pattern ...] [--no-anchors] [--install-git-hook] [--include-full-selftest]`：重算计划并同步更新/清理退役托管文件；手改托管文件默认保留（`[KEEP-MODIFIED]`）。
- `promote <repo> [--dry-run]`：等价于 `upgrade <repo> --mode enforce`，用于观察期稳定后一键转正。
- `status <repo> [--json]` / `remove <repo> [--dry-run] [--purge-owned]`：`remove` 除删除 `managed` 与 `manifest.json` 外，自动剔除 CLI 注入的 `AGENTS.md` 锚点、`CLAUDE.md`/`GEMINI.md` 指针、`package.json#guardrails` 与 `.git/hooks/pre-push` 块，绝不误删 `owned`。

## 2. 执行通道（`channel`）、精简落盘与 `.guardrails/manifest.json`

```json
{
  "skillVersion": "3.1.0",
  "channel": "existing-test",
  "tier": "full",
  "mode": "warn",
  "enabled": ["java-index", "java-config", "java-arch"],
  "skipped": { "java-migration": "flyway not detected" },
  "secretSafePatterns": ["^CORP_KEY:[A-Za-z0-9_-]+$"],
  "envIgnoreVars": ["VERCEL_*"],
  "srcDirs": ["workers"],
  "managed": { "backend/src/test/java/com/corp/guardrails/GuardrailSupport.java": "<sha256>" },
  "owned": ["docs/ai-context/engineering-index.md", "backend/src/test/resources/archunit.properties"],
  "counters": {}
}
```

- **三通道策略**：`local`（无 CI 审批默认，落索引+快速本地检验，跳过重型 `java-migration`）；`existing-test`（已有 CI 跑既有测试，默认 `mode: "warn"` 保 CI 绿灯，本地 `--enforce` / `-Dguardrails.mode=enforce` 强验）；`ci`（已获 CI 授权，全量强制卡点）。
- **精简落盘（Slim Deploy）**：`install`/`adopt`/`upgrade` 默认裁剪公共脚本中 `# guardrails:selftest-full-start..end` 大段临时目录测试，减少 ~30–40% 目标仓托管体积（仍保留核心 `--self-test` 冒烟，可用 `--include-full-selftest` 保留全量）。
- **托管 vs 自有**：托管脚本带 `@guardrails-version 3.1.0` 与 `@guardrails-managed`；`baselines/**`、`archunit.properties`、`guardrails-*`、`guardrails-archunit-store/**`、自定义检查与索引归属 `owned`。

## 3. 密管误报分流与单一归属原则

- **密管误报分流**：四端（CLI/Node/Python/Java）对齐识别 `ENC(...)`/`ENC=(...)`/`ENC[...]`/`SM4(...)`/`AES(...)`/`{cipher}`/`kms://`/`vault://`/`nacos://`/`apollo://` 及占位词（`changeme`/`placeholder`/`example`/`none`）；自定义密文格式通过 `manifest.json#secretSafePatterns`（`--safe-secret-pattern`）放行或 `--disable` 跳过，**严禁将合规密文冻结进 `allowlist`/`baseline`**。
- **One-Check-One-Owner**：根有 `package.json`/`pyproject.toml` 时由根 Runner 持有 `index` 并跳过 `java-index`；若仓库无 `.env*` 或配置/迁移文件，自动跳过 `env-parity` / `python-config` 避免空检退出 `2`。

## 4. Runner CLI、安全脱敏与 Agent/Git Hook 闭环

- **模板配对**：Node >= 18 用 [`check-runner.mjs`](../assets/common/check-runner.mjs) + [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) + [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs)；Python >= 3.8 用 [`check_runner.py`](../assets/common/check_runner.py) + [`check_index_sync.py`](../assets/common/check_index_sync.py) + [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py)。
- **Runner 参数**：无参校验（`0` 过 / `1` 违 / `2` 错或超时或 `0 checked`）、`--self-test`、`--only`、`--checks-dir`、`--warn`、`--enforce`、`--fix`、`--prune-resolved`、`--update-baseline`。
- **可选执行闭环**：传 `--install-git-hook` 可在本地写入未入库 `.git/hooks/pre-push` 定界块；或由团队在 Agent Harness 配置 `PostToolUse` 钩子自动执行强验命令：

```json
{ "hooks": { "PostToolUse": [{ "matcher": "Write|Edit", "command": "node scripts/guardrails/check-runner.mjs --enforce" }] } }
```

## 5. 工程索引、`AGENTS.md` 与安全回滚

- **高信号索引**：`docs/ai-context/engineering-index.md`（`<= 120` 行），含 1–3 条 `golden-path=<rel>`、边界禁忌、密管约定与强验命令；`counters` 默认 `{}`：

```markdown
# Engineering Context Index
- Golden Path (Order Flow): [OrderService](../../app/src/main/java/com/corp/order/OrderService.java) <!-- GUARDRAIL: golden-path=app/src/main/java/com/corp/order/OrderService.java -->
- Boundaries: Controller 禁返 PO/DO；`@Transactional` 内禁远程 RPC；配置密钥统一走 `ENC=(...)`
- Local Enforce Check: `mvn -pl app -am test -Dtest=*GuardrailTest -DfailIfNoTests=false -Dguardrails.mode=enforce`
```

- **合并锚点与回滚**：`guardrails.mjs` 默认在 `AGENTS.md` 表格或 `BEGIN/END engineering-guardrails` 块幂等写入（跟随原语言），并在既有 `CLAUDE.md`/`GEMINI.md` 补单行指针（`--no-anchors` 可跳过）。回滚禁 `git checkout -- .` / `reset --hard` / `git clean`，一律执行 `node <skill>/assets/tools/guardrails.mjs remove <repo>`。
- **《软约束合规核验单》7 项**：① 态位、通道/档位/模式与脏文件快照；② 业务 `git diff=0`；③ `managed`/`owned` 清单；④ 去重与密管分流裁决；⑤ `--self-test` / `localVerifyCommand` / 原测试对比；⑥ Golden Path 与禁忌摘要；⑦ 精确卸载命令。

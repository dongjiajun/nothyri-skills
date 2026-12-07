---
name: engineering-guardrails
description: 仅在用户显式要求初始化、接管、升级或扩充工程级架构与一致性护栏时使用；日常功能开发、修 Bug 与代码审查勿触发。
disable-model-invocation: true
---

# Engineering Guardrails

在不改动业务语义与开发工作流的前提下，通过确定性脚手架 CLI [`guardrails.mjs`](./assets/tools/guardrails.mjs) 与原生测试/精简根脚本，为工程外挂**可执行护栏**与**高信号工程索引**（Golden Path + 架构禁忌 + 一键强验）。无 Node >= 18 时，转入 [`references/manual.md`](./references/manual.md) 手工闭环。

## 核心边界

1. **业务零侵入**：业务源码、生产配置、生产依赖与运行期行为零改动；仅真正存量明文旧债入基线/白名单。**严禁修改已部署 Flyway 历史 SQL**。
2. **密管误报分流**：内置识别 `ENC(...)`/`ENC=(...)`/`SM4(...)`/`{cipher}`/`kms://`/`vault://`；命中企业自定义格式时，通过 `manifest.json#secretSafePatterns`（`--safe-secret-pattern`）放行或 `--disable` 跳过，**严禁将合规密文当存量旧债冻结**。
3. **安全脱敏只读**：默认校验纯离线只读（拒越界软链）；输出、探测与基线自动脱敏，严禁含凭据原文或放宽 CI 权限。
4. **复用与单一归属**：先复用既有 `docsCheck` / `eslint` / `import-linter` / `checkstyle`；根有 Node/Python Runner 时 Java 不重复落地索引检查；Go/Rust/.NET 落地索引 Runner 并提示生态原生工具（`go vet`/`cargo clippy`/`dotnet`）。
5. **最小可回滚挂载**：`.guardrails/manifest.json` 隔离 `managed` 与 `owned`；CLI 默认精简落盘（裁剪大段自检代码，可用 `--include-full-selftest` 保留），`remove` 同步清理 CLI 注入的锚点、`package.json` script 与 `.git/hooks/pre-push` 块。

## 执行载体与观察期策略

- **三通道执行载体（`--channel`）**：
  - `local`（无 CI 审批默认）：落 `AGENTS.md` + `engineering-index.md` + 轻量快速本地强验（跳过需长期建账的 `java-migration` 等重型项，可 `--tier full` 开启；可选 `--install-git-hook` 配未入库 `.git/hooks/pre-push`）。
  - `existing-test`（已有 CI 跑 `mvn test`/`pytest`/`npm test`，不改流水线）：`manifest.json` 设 `"mode": "warn"` 保 CI 绿灯（ArchUnit 缺失 store 亦降级 `[WARN]`）；本地用 `--enforce` / `-Dguardrails.mode=enforce` 强验，稳定后 `promote` 转正。
  - `ci`（已获 CI 授权）：启用完整 `Full` 护栏、棘轮基线与强制卡点。
- **Lite / Full**：活跃源码 `< 30` 文件或已有成熟边界校验默认 `Lite`；无 `.env*` 或配置/迁移的仓库自动跳过对应空检避免报错退出 `2`。

## 四步确定性工作流（CLI 驱动）

1. **探测与规划**：记录 `git status --porcelain` 快照，静默运行 `node <skill>/assets/tools/guardrails.mjs doctor <repo> --json` 识别栈、公共包前缀、CI 测试与密文格式：
   - **态 1（终止）**：`Archived`/`Deprecated`/`Read-Only`/`Frozen` 或无构建配置与可维护源码 → 零写入终止。
   - **态 2（单次确认）**：已有 `AGENTS.md`/护栏、脏工作区、`>12` 月未维护，或报 `CUSTOM_SECRET_FORMAT_DETECTED`/`ARCHUNIT_DEP_MISSING`/`MULTI_APP_JAVA_REPO` → 汇总单次确认。
   - **态 3（直接推进）**：干净活跃仓或已获授权 → 进入落盘。
2. **预览与落盘**：先 `--dry-run` 核对变更，再执行命令（支持 `--channel`、`--runner`、`--safe-secret-pattern`、`--enable`/`--disable`、`--no-anchors`、`--install-git-hook`、`--include-full-selftest`）：
   - 初始化 / 接管：`install <repo> [...]` / `adopt <repo> [...]`（自动幂等写入 `AGENTS.md` 锚点、`CLAUDE.md`/`GEMINI.md` 单行指针、`package.json#guardrails` 与 `archunit.properties`）。
   - 升级 / 转正 / 卸载：`upgrade <repo> [--mode|--tier|--channel|--enable|--disable|--force]`、`promote <repo>`（一键切 `enforce`）、`remove <repo>`（删 `managed` + 清理锚点与 hook，保留 `owned`）。
3. **收口检查清单（逐项核实）**：
   - [ ] 创建/更新 `docs/ai-context/engineering-index.md`（`<= 120` 行），含 1–3 条 `golden-path=<rel>`、**模块边界与架构禁忌**、**密管约定**与**本地强验命令**（`counters` 保持 `{}`）。
   - [ ] 复核自动合入的 `AGENTS.md`（跟随原语言，禁本机绝对路径或特定 harness 术语；必要时补充构建/测试说明）。
   - [ ] 若启用 `java-arch` 且首次建库：临时设 `archunit.properties` 双 `true`（或 `-Darchunit.freeze.refreeze=true`）生成 store 后立即锁回双 `false`。
   - [ ] 若启用 `java-migration` 且存量含历史破坏性 DDL：仅首次执行 `-Dguardrails.bootstrap=true` 建账（**绝不修改历史 SQL**）。
4. **自证与交付**：
   - [ ] 跑通部署脚本 `--self-test`（或 Java `localVerifyCommand`）与默认强验校验；
   - [ ] 对比既有单测前后结果（严禁对既有单元重跑 `--update-baseline`）；
   - [ ] 输出《软约束合规核验单》与精确 `remove` 卸载命令（禁 `git checkout -- .` / `reset --hard`）。

## 按需加载路由

- **核心协议、Manifest、通道、Anchor/Hook 与升级契约（必读）**：[`references/protocol.md`](./references/protocol.md)
- **Java / Spring Boot 多模块、Flyway 建账与 ArchUnit 指南**：[`references/java-microservice.md`](./references/java-microservice.md)
- **TypeScript / Web / Python / Go / Rust 工程指南**：[`references/ts-python-stacks.md`](./references/ts-python-stacks.md)
- **无 Node >= 18 离线手工兜底**：[`references/manual.md`](./references/manual.md)

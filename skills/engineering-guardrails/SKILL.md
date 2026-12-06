---
name: engineering-guardrails
description: 仅在用户显式要求初始化、接管、升级或扩充工程级架构与一致性护栏时使用；日常功能开发、修 Bug 与代码审查勿触发。
disable-model-invocation: true
---

# Engineering Guardrails

在不改动业务语义与开发工作流的前提下，通过确定性脚手架 CLI [`guardrails.mjs`](./assets/tools/guardrails.mjs) 与原生测试/精简根脚本，为工程外挂**可执行护栏**与**受检工程索引**（含 Golden Path）。无 Node >= 18 时，转入 [`references/manual.md`](./references/manual.md) 手工闭环。

## 核心边界

1. **业务零侵入**：业务源码、生产配置、生产依赖与运行期行为零改动；存量旧债由基线/store 冻结隔离。
2. **安全脱敏只读**：默认校验纯离线只读（拒越界软链）；输出与基线自动脱敏，严禁含凭据原文；CI 禁放宽权限或引未锁 hash Action。
3. **复用优先 + 同类检查全仓只实现一次**：先复用既有 `docsCheck` / `eslint` / `import-linter` / `checkstyle`；根有 Node/Python Runner 时 Java 不再重复落地索引检查；未单列栈（Go/Rust/C#）直接挂生态成熟工具。
4. **防假绿与可静态判定**：禁止 `0 checked` 或未知计数器静默绿灯；规范文档仅产出「可静态判定条款提案」由人拍板，禁产无校验纯散文。
5. **最小可回滚挂载**：通过 `.guardrails/manifest.json` 严格隔离托管文件（`managed`）与项目自有资产（`owned`），卸载/升级永不误删自有资产。

## 分级与观察期策略

- **Lite / Full**：活跃源码 `< 30` 文件或已有成熟边界校验默认 **Lite**（索引 + 最小校验 + `AGENTS.md`）；中大型或 Monorepo 默认 **Full**（加环境/配置密钥、迁移不可变性与分层边界）。
- **观察期模式**：全新干净仓推荐 `mode: "enforce"`；存量演进仓首次接入推荐 `mode: "warn"`（输出 `[WARN]` 且退出 `0`，运行时/运行时异常仍退出 `2`），待团队清零新债后再切 `enforce`。

## 四步确定性工作流（CLI 驱动）

1. **探测与规划**：
   先记录 `git status --porcelain` 快照，再静默运行 `node <skill>/assets/tools/guardrails.mjs doctor <repo> --json` 识别技术栈、已有工具、冲突与态位：
   - **态 1（终止）**：仓库标记 `Archived`/`Deprecated`/`Read-Only`/`Frozen` 或无构建配置与可维护源码 → 零写入终止。
   - **态 2（单次确认）**：已存在 `AGENTS.md`/护栏、未提交业务改动或 `>12` 个月未维护 → 汇总探测方案（档位、`warn`/`enforce`、去重启用项、冲突）单次确认；若用户已明确增量授权则直接放行。
   - **态 3（直接推进）**：干净活跃仓或获授权 → 进入落盘。
2. **预览与落盘**：
   先执行 `--dry-run` 确认变更列表，再执行对应命令：
   - 新仓初始化：`install <repo> [--tier lite|full] [--mode warn|enforce]`
   - 旧护栏接管：`adopt <repo> [--mode warn|enforce]`（保留 `owned` 基线/白名单/自定义检查，清理退役重复文件）
   - v3 升级 / 卸载：`upgrade <repo>`（跳过手改文件，除非 `--force`）/ `remove <repo>`（仅删 `managed`，不删 `owned`）
3. **人工判断收口**：
   - 由 Agent 挑选 1–3 条稳定高层 Golden Path 编写 `engineering-index.md`（`<= 120` 行，默认**不启用**计数器且不新增重复计数语法；已配 `counters` 漂移时可用 `--fix` / `-Dguardrails.fix=true` 对齐）。
   - 按合并式策略将校验入口并入既有 `AGENTS.md`（跟随原文件语言，有验证表则追加行，否则才用 `BEGIN/END` 定界块；`CLAUDE.md`/`GEMINI.md` 仅末尾补单行指针）。**严禁**写入本机绝对路径、no-op 负向句或特定 harness 术语。
4. **自证与交付**：
   跑通 `--self-test`（Java 跑原生测试）、默认护栏校验与既有测试对比（必要时以 `--prune-resolved` 清理已修复基线，严禁对既有单元重跑 `--update-baseline`），输出《软约束合规核验单》与精确回滚/卸载命令（如 `remove`；禁 `git checkout -- .` / `reset --hard`）。

## 按需加载路由

- **核心协议、Manifest 与索引/合并契约（必读）**：[`references/protocol.md`](./references/protocol.md)
- **Java 后端 / 微服务**（模块化 5 模板与特性裁剪）：[`references/java-microservice.md`](./references/java-microservice.md)
- **TypeScript / Web / Python / Monorepo**：[`references/ts-python-stacks.md`](./references/ts-python-stacks.md)
- **无 Node >= 18 离线手工兜底**：[`references/manual.md`](./references/manual.md)

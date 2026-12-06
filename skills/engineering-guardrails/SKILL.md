---
name: engineering-guardrails
description: 仅在用户显式要求初始化或扩充工程级架构与一致性护栏时使用；日常功能开发、修 Bug 与代码审查勿触发。
disable-model-invocation: true
---

# Engineering Guardrails

在不绑定开发工作流、不改动业务语义的前提下，为工程外挂**可执行护栏**与**受检工程索引（含标杆链路 Golden Path）**，建立跨人工、Harness 与模型的结构安全网，并将项目专属隐性不变量沉淀为确定性检查。

## 前置准入闸口（静默探测，禁就规则本身提问）

写入前先运行 `git status --porcelain` 记录事前脏文件快照，再落入唯一分支：

1. **态 1 · 直接终止（零写入）**：仓库顶层声明/徽章明确标记 `Archived` / `Deprecated` / `Read-Only` / `Frozen`，或无构建配置与可维护源码。
2. **态 2 · 灰区单次确认**：仓库已存在 `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` 或自定义护栏（含成体系护栏）、存在未提交业务改动，或最近非 bot 提交距今超过 12 个月 → 汇总现状与推荐档位（Lite / Full）单次确认（中止 / 增量补齐 / 接管整合）；即使选择**接管整合**，也**严禁删改既有 `AGENTS.md` 原有门禁章节或覆盖既有有效护栏**。若用户已在本次调用中明确给出增量授权则直接放行。
3. **态 3 · 直接推进与增量保护**：干净活跃空白仓（或获显式授权）直接走完四步闭环。增量重跑时**严禁对已有检查单元再运行 `--update-baseline` 或覆盖既有基线/迁移清单**（仅对既有基线运行 `--prune-resolved` 清理已修复项），仅新增差异单元、追加索引并幂等替换 `AGENTS.md` 定界块。

## 五条硬边界

1. **业务与运行期零侵入**：业务源码、生产配置、生产依赖与运行期行为零改动；存量旧债用基线冻结隔离。
2. **安全、脱敏与只读底线**：默认校验纯离线只读（零网络、零改仓库、拒越界软链）；输出与基线自动脱敏，**严禁含凭据或密钥原文**；CI 挂载禁放宽权限或引未锁 hash Action。
3. **最小可回滚挂载**：新增护栏与索引放独立目录/测试包；仅对构建 `test` 依赖、校验入口、CI、根 `AGENTS.md`（统一跨 Agent 锚点；既有 `CLAUDE.md` / `GEMINI.md` 仅补单行幂等指针）做带 `[engineering-guardrails]` 标记的增量挂载。
4. **指令自证与防假绿**：禁产无校验纯散文；脚本单元须支持 `--self-test` 正反例自证，且禁止在命中 `0` 条检查或未知计数器时静默绿灯通过。
5. **生态适配与去重**：
   - **Java 工程**：直接用原生 JUnit 测试类承载索引、配置、迁移与架构护栏，不跨 JVM 桥接脚本。
   - **Node / Python 单仓或混合 Monorepo**：仅在**仓库根部维护唯一一套 `scripts/guardrails/`**，严禁跨子工程重复拷贝异构 Runner。
   - **Go / Rust / C# 等未单列栈**：直接挂载生态成熟工具（`golangci-lint`/`depguard`、`cargo clippy`、NetArchTest）配合索引与 `AGENTS.md`，不强迫模型重造重型框架。

## 分级落地（轻量档 Lite / 完整档 Full）

- **Lite（轻量档）**：活跃源码 `< 30` 文件的小仓，或已配成熟 SonarQube/ArchUnit/ESLint 边界校验的仓库默认采用 → 仅落**受检索引 + 最小索引校验 + `AGENTS.md` 定界块**（Java 用 `IndexGuardrailTest`，非 Java 用 `check-runner.*` + `check-index-sync.*`）。
- **Full（完整档）**：中大型演进仓、多模块或 Monorepo 默认采用 → 落**全套护栏 + 基线棘轮**（含环境/配置密钥、迁移不可变性与分层边界）。用户可显式指定升档或降档。

## 按需加载路由

- **通用核心协议（必读）**：[`references/protocol.md`](./references/protocol.md)
- **Java 后端 / 微服务**（`pom.xml` / `build.gradle*`）→ [`references/java-microservice.md`](./references/java-microservice.md) 与 [`assets/java-microservice/`](./assets/java-microservice/)
- **TypeScript / Web / Python 工程**（或含前端/Python 的 Monorepo）→ [`references/ts-python-stacks.md`](./references/ts-python-stacks.md) 与 [`assets/common/`](./assets/common/)

## 四步执行闭环与完成判据

1. **探测画像**：盘点构建器、测试引擎、模块边界、源码规模/既有门禁（确定 Lite/Full 档位）与 1–3 条标杆链路（Golden Path）。
2. **外挂落盘与基线初始化**：创建原生测试或根部 `scripts/guardrails/` 护栏与受检索引；仅对本次**新引入**的基线单元初始化 `--update-baseline`（已有单元严禁用 `--update-baseline`，改用 `--prune-resolved`）。*判据*：相对事前快照业务与生产配置 `diff` 为 `0`。
3. **最小挂载与本地入口**：接入本地测试流/CI，并在根 `AGENTS.md` 维护 `≤ 30` 行定界块（既有 `CLAUDE.md` / `GEMINI.md` 仅末尾补单行幂等指针）。
4. **红绿自证与合规交付**：非 Java 栈跑通 `--self-test`，Java 栈以**原生 JUnit 测试全绿**替代 `--self-test`；完成全量护栏校验与原有测试流对比（原集成测试原本离线失败时列明前后对比），按 `protocol.md` 输出《软约束合规核验单》（注明选定档位与依据）与安全回滚指令。

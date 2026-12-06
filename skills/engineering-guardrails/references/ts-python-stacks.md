# TypeScript / Web / Python 工程指南

适用于 Node/TypeScript 单包、pnpm/Turbo Monorepo 及 Python 服务。**生态静态边界复用社区成熟工具，脚本轨仅承担索引同步与轻量化跨文件一致性校验**，禁止在无 AST 工具时用脆弱正则重写完整编译器。

## 1. 混合 Monorepo 协同规则

- **单一根 Runner 原则**：无论包含多少子包（如 `backend/` + `frontend/` + `apps/miniprogram/`），非 Java 脚本检查统一收敛在 **`<gitRoot>/scripts/guardrails/`** 下一份总入口（优先选用根部已有 `package.json` 的 `check-runner.mjs`），严禁在子包复制多份异构 Runner。
- **跨容器 CI 兼容**：若仓库既有 CI job 拆分为无 JDK 的前端容器与无 Node 的后端容器，前端检查挂在根/前端 `verify` 脚本，后端护栏由 `mvn test` 原生 JUnit 承担，不在根脚本硬串跨运行时调用。

## 2. TypeScript / Web 生态高 ROI 护栏清单

| 检查维度 | 推荐载体（优先复用既有工具） | 落地标准 |
|---|---|---|
| 模块隔离与单向通信 | 既有 ESLint `no-restricted-imports`（或独立轻量 `dependency-cruiser`） | 禁止同级业务 `modules/` 间直接相互 import（强制走事件总线/公共契约）；禁止 UI 层反向引内部实现。 |
| 共享包与 API 契约同步 | `scripts/guardrails/checks/check-contract-freshness.mjs` | 若存在 `openapi.yaml` + 生成 SDK 脚本（或 workspace 共享包），校验产物存在性、关键版本号对齐与显式导出。 |
| 环境变量与密钥防线 | [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs) | 自动发现深度 ≤ 3 的 Monorepo 子包 `.env.example`（继承根键）并扫描 `src`/`app`/`pages`/`lib` 等目录；基于 3 态 `.gitignore` 感知跳过未追踪已忽略的本地 `.env*`（已追踪或未忽略 `.env*` 必扫），配合 `BaselineRatchet` + `--prune-resolved` 脱敏防漏。 |
| 工程索引与标杆链路 | [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) | 校验 `engineering-index.md` 链接、`golden-path` 与实数统计哨兵（挂载于根 `package.json` `verify`/`check`）。 |

## 3. Python 工程高 ROI 护栏清单

| 检查维度 | 推荐载体（优先复用既有工具） | 落地标准 |
|---|---|---|
| 分层依赖边界 | `import-linter`（若已有 `pyproject.toml` 可选加入 dev 依赖）或 `ruff` 规则 | 锁定 `api`/`routes` → `services` → `domain`/`repositories` 单向依赖与环路检测。 |
| 配置与迁移安全 | [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py) | 扫描 `.env*`（3 态 `.gitignore` 感知）及 `.yml`/`.yaml`/`.toml`/`.ini`/`.cfg` 明文凭据与 URL 凭据（含非密钥元信息排除，不泄原文）；校验 Alembic（重复 `revision`/多 `head`）与 Django（重复数字前缀/`DeleteModel`）迁移、`migrations.checksums.txt`（LF 归一化 SHA-256）防篡改与未授权破坏性 DDL；支持 `BaselineRatchet`、`--prune-resolved` 与 `--self-test`。 |
| 工程索引与标杆链路 | [`check_index_sync.py`](../assets/common/check_index_sync.py) | 校验索引相对链接、`golden-path`（兼容非 UTF-8 文件）与动态计数，挂载于 `pytest`/CI check 入口。 |

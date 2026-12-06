# TypeScript / Web / Python 工程指南（v3.0）

适用于 Node/TypeScript 单包、pnpm/Turbo Monorepo 及 Python 服务。**生态静态边界优先复用既有工具，脚本轨仅承担索引同步与轻量化跨文件一致性校验**，禁止用脆弱正则重写编译器。

## 1. 混合 Monorepo 与动态 Workspace 发现

- **单一根 Runner 原则**：无论包含多少子包（如 `frontend/` + `backend/` + `apps/miniprogram/`），非 Java 脚本检查统一收敛在 **`<gitRoot>/scripts/guardrails/`** 下一份总入口；混合仓由根 Runner 唯一持有索引校验，Java 侧不重复落地 `IndexGuardrailTest`。
- **动态 Workspace 发现**：[`check-env-parity.mjs`](../assets/common/check-env-parity.mjs) 优先解析根目录 `pnpm-workspace.yaml`（支持字面量目录如 `frontend`、`/**` 结尾及 `apps/*` 等 glob，自动忽略 `!` 排除项）与 `package.json#workspaces`（数组或 `workspaces.packages`）；仅当两者均未定义时才回退到 `['apps', 'packages', 'services', 'libs']`。当仅根部存在 `.env.example` 时，会自动扫描所有已解析 workspace 子包中无独立 `.env.example` 的源码目录（`src`/`app`/`pages`/`lib`/`server`/`api`/`components`）。
- **跨容器 CI 与 Lint 忽略**：前后端分离 CI 各自挂载对应运行时校验，不在根脚本硬串跨语言调用；严格 ESLint / Ruff 仓在忽略列表中加入 `scripts/guardrails/**`。

## 2. `--fix`、`--warn` 与 `check-runner` 参数

- **`--warn` 观察期**：`node scripts/guardrails/check-runner.mjs --warn` 或 `python -B scripts/guardrails/check_runner.py --warn`（或在 `.guardrails/manifest.json` 设 `"mode": "warn"`）时，违规打印 `[WARN]` 并退出 `0`；运行时错误、超时或 `0 checked` 仍退出 `2`。
- **`--fix` 安全自愈**：
  - `check-index-sync.* --fix`：将 `engineering-index.md` 中已注册于 `manifest.json#counters` 的漂移计数值重写为实际计数（跳过代码块与行内反引号）。
  - `check-env-parity.mjs --fix`：执行 `BaselineRatchet.pruneResolved()` 清理已解决的基线条目（0 变更时不写文件）。
  - `check_config_and_migrations.py --fix`：修剪已解决基线条目，并为**新发现的未归档** Alembic/Django 迁移文件向 `baselines/migrations.checksums.txt` 追加 LF 归一化字节级 SHA-256（**绝不修改或删除已归档历史条目**）。

## 3. TypeScript / Web 生态护栏与 ESLint 合并注意

| 检查维度 | 推荐载体 | 落地要点 |
|---|---|---|
| 模块隔离与单向通信 | 既有 ESLint `no-restricted-imports`（或 `dependency-cruiser`） | 禁止同级业务 `modules/` 直接相互 import；禁止 UI 层反向引内部实现。 |
| 环境变量与密钥防线 | [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs) | 支持 `process.env.KEY`、`process.env['KEY']` 与解构；跳过注释与测试文件；`.env*` 走 3 态 Git 过滤；支持 `BaselineRatchet` 与 `--fix`。 |
| 工程索引与标杆链路 | [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) | 校验索引链接、`golden-path` 与 `manifest.json#counters` 注册计数（默认关闭）；挂根 `package.json` `"guardrails"` script。 |
| 契约/版本同步（按需） | 项目自定义 `check-project-contract.mjs` | 仅在无既有 `versionSync` 脚本时按需自建，归入 `manifest.json#owned`。 |

> **ESLint Flat Config（`eslint.config.*`）合并警示**：接入或扩展 `no-restricted-imports` 时，**严禁直接覆盖既有的 `rules['no-restricted-imports']` 对象或数组**！必须读取原配置中已有的 `paths` 与 `patterns`，在其基础上合并追加新受限规则，防止破坏仓库原有的跨层/第三方库禁用门禁。

## 4. Python 生态护栏清单

| 检查维度 | 推荐载体 | 落地要点 |
|---|---|---|
| 分层依赖边界 | `import-linter`（`pyproject.toml` dev 依赖）或 `ruff` | 锁定 `api`/`routes` → `services` → `domain`/`repositories` 单向依赖与环路检测。 |
| 配置与迁移安全 | [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py) | 扫描 `.env*` 与 `.yml`/`.yaml`（含 `docker-compose*.yml`）/`.toml`/`.ini`/`.cfg` 明文与 URL 凭据；校验 Alembic（重复 `revision`/多 `head`/破坏性 DDL）与 Django（重复前缀/破坏性操作）；支持 `--fix` 追加新迁移哈希（Python 3.8+ 兼容）。 |
| 工程索引与标杆链路 | [`check_index_sync.py`](../assets/common/check_index_sync.py) | 校验相对链接、`golden-path` 与受管计数器；可通过根 `pytest` 子进程包装（断言 `check_runner.py` 退出码 `0`）接入。 |

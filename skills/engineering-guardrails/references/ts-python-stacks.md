# TypeScript / Web / Python 工程指南

适用于 Node/TypeScript 单包、pnpm/Turbo Monorepo 及 Python 服务。**生态静态边界复用社区成熟工具，脚本轨仅承担索引同步与轻量化跨文件一致性校验**，禁止在无 AST 工具时用脆弱正则重写完整编译器。

## 1. 混合 Monorepo 协同规则

- **单一根 Runner 原则**：无论包含多少子包（如 `backend/` + `frontend/` + `apps/miniprogram/`），非 Java 脚本检查统一收敛在 **`<gitRoot>/scripts/guardrails/`** 下一份总入口（优先选用根部已有 `package.json` 的 `check-runner.mjs`），严禁在子包复制多份异构 Runner。
- **跨容器 CI 兼容**：若仓库既有 CI job 拆分为无 JDK 的前端容器与无 Node 的后端容器，前端检查挂在根/前端 `"guardrails"`/`"verify"` 脚本，后端护栏由 `mvn test` 原生 JUnit 承担，不在根脚本硬串跨运行时调用。
- **严苛企业仓 Lint 忽略提示**：若仓库配置了严格全局 ESLint 或 Ruff 拦截测试/脚本目录，在对应配置忽略列表中添加 `scripts/guardrails/**` 即可。

## 2. TypeScript / Web 生态高 ROI 护栏清单

| 检查维度 | 推荐载体（优先复用既有工具） | 落地标准 |
|---|---|---|
| 模块隔离与单向通信 | 既有 ESLint `no-restricted-imports`（或独立轻量 `dependency-cruiser`） | 禁止同级业务 `modules/` 间直接相互 import（强制走事件总线/公共契约）；禁止 UI 层反向引内部实现。 |
| 共享包与 API 契约同步 | `scripts/guardrails/checks/check-contract-freshness.mjs`（**可选项目定制单元**，非预置模板） | 若存在 `openapi.yaml` + 生成 SDK 脚本（或 workspace 共享包），按需由项目自建该检查，校验产物存在性、关键版本号对齐与显式导出。 |
| 环境变量与密钥防线 | [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs) | 自动发现深度 `≤ 3` 的子包 `.env.example`（无子包模板仅存在根 `.env.example` 时自动回退扫描 `apps/*` / `packages/*` 及根 `src`/`app`/`pages`/`lib`）；扫描识别 `process.env.KEY`、`process.env['KEY']` 与解构 `const { KEY } = process.env`，自动跳过注释行与测试文件（`*.test.*`/`*.spec.*`/`__tests__/`）；对 `.env*` 采用批量 Git 过滤（`git ls-files` + `git check-ignore` 3 态感知，已追踪或未忽略必扫）；支持 `BaselineRatchet` + `--prune-resolved` 脱敏，`0 checked` 返回退出码 `2` 防假绿。 |
| 工程索引与标杆链路 | [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) | 校验 `engineering-index.md` 链接、`golden-path` 与已注册计数哨兵（挂载于根 `package.json` 独立 `"guardrails"` script key）。 |

## 3. Python 工程高 ROI 护栏清单

| 检查维度 | 推荐载体（优先复用既有工具） | 落地标准 |
|---|---|---|
| 分层依赖边界 | `import-linter`（若已有 `pyproject.toml` 可选加入 dev 依赖）或 `ruff` 规则 | 锁定 `api`/`routes` → `services` → `domain`/`repositories` 单向依赖与环路检测。 |
| 配置与迁移安全 | [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py) | 扫描 `.env*`（3 态 `.gitignore` 感知）及 `.yml`/`.yaml`（含 `docker-compose*.yml`）/`.toml`/`.ini`/`.cfg` 明文与 URL 凭据（含非密钥元信息排除，不泄原文）；校验 Alembic（重复 `revision`/多 `head`/破坏性 DDL）与 Django（重复数字前缀/`DeleteModel`/`RemoveField` 等）迁移；基于 `baselines/migrations.checksums.txt`（LF 归一化 `rel/path=sha256`，仅在缺失时由 `--update-baseline` 引导初始化且不覆盖已归档哈希）防篡改；支持 `BaselineRatchet`、`--prune-resolved`、`--self-test` 与 `0 checked` 退出码 `2`。 |
| 工程索引与标杆链路 | [`check_index_sync.py`](../assets/common/check_index_sync.py) | 校验索引相对链接、`golden-path`（兼容非 UTF-8 文件）与动态计数。可通过根 `pytest` 极简包装（如 `tests/test_guardrails.py` 子进程调用 `check_runner.py` 断言退出码 `0`）或 CI check 入口无缝挂载。 |

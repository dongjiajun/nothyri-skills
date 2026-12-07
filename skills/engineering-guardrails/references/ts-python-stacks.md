# TypeScript / Web / Python / 通用生态指南（v3.1）

适用于 Node/TypeScript 单包、pnpm/Turbo Monorepo、Python 服务及 Go/Rust/.NET 仓库。**生态静态边界优先复用既有工具，脚本轨仅承担索引同步与轻量化跨文件一致性校验**，禁止用脆弱正则重写编译器。

## 1. 混合 Monorepo、空检自动跳过与 Go/Rust/.NET 支持

- **单一根 Runner 原则**：混合仓仅当根部存在 `package.json`/`pyproject.toml` 时在 **`<gitRoot>/scripts/guardrails/`** 落地总入口并跳过 `java-index`；Java 仓若仅在子目录含附属前端 `package.json` 传 `--runner java`。
- **无 `.env*` / 配置时的安全跳过**：若 Node 仓无 `.env*`/`.env.example`，`doctor` 自动跳过 `env-parity`；若 Python 仓无 `.env*`/YAML/TOML/INI/迁移目录，自动跳过 `python-config`，防止 `0 checked` 导致误报退出 `2`（需要时可用 `--enable` 显式开启）。
- **Go / Rust / .NET 兜底**：纯 Go（`go.mod`）、Rust（`Cargo.toml`）、.NET（`*.sln`/`*.csproj`）仓自动复用 Node 索引校验并在 `AGENTS.md` 注入生态原生门禁提示（`go vet ./...` / `golangci-lint run`、`cargo clippy --all-targets -- -D warnings`、`dotnet build /warnaserror`）。
- **动态 Workspace 与自定义扫描目录**：[`check-env-parity.mjs`](../assets/common/check-env-parity.mjs) 优先解析 `pnpm-workspace.yaml` 与 `package.json#workspaces`，覆盖 `src`/`app`/`pages`/`lib`/`server`/`api`/`components`/`utils`/`shared`/`workers`/`functions`/`config`，并支持 `.guardrails/manifest.json` 的 `"srcDirs": ["custom_dir"]` 扩展。

## 2. `--enforce`、`--warn`、`envIgnoreVars` 与 `--fix`

- **强制 vs 观察期**：`node scripts/guardrails/check-runner.mjs --enforce` 或 `python -B scripts/guardrails/check_runner.py --enforce` 可覆盖 `manifest.mode: "warn"`，本地自检严格退出 `1`；`--warn` 下违规打印 `[WARN]` 退出 `0`（运行报错仍退出 `2`）。
- **运行时变量放行（`envIgnoreVars`）**：已内置 `NODE_ENV`/`CI`/`PORT`/`VERCEL_*`/`NEXT_RUNTIME`/`AWS_REGION`/`GITHUB_*`/`KUBERNETES_*` 等标准运行时变量；自定义平台注入变量可在 `.guardrails/manifest.json` 配置 `"envIgnoreVars": ["CORP_RT_*", "MY_FLAG"]`。
- **企业密文兼容（`secretSafePatterns`）**：[`check-env-parity.mjs`](../assets/common/check-env-parity.mjs) 与 [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py) 均内置放行 `ENC(...)`/`ENC=(...)`/`SM4(...)`/`{cipher}`/`kms://`/`vault://` 及 `changeme`/`placeholder` 等占位词，并读取 `manifest.json#secretSafePatterns`（非法正则退出 `2`）。合规密文**不得**写入 `baselines/`。
- **`--fix` 安全自愈范围**：
  - `check-index-sync.* --fix`：重写 `engineering-index.md` 中已注册 `manifest.json#counters` 的漂移值。
  - `check-env-parity.mjs --fix`：仅执行 `BaselineRatchet.pruneResolved()` 清理已解决基线（缺失 `.env.example` 变量需手工补全或配 `envIgnoreVars`）。
  - `check_config_and_migrations.py --fix`：修剪已解决基线，并为未归档 Alembic/Django 迁移追加 LF SHA-256（**不篡改已归档哈希**）。

## 3. TypeScript / Web 与 Python 生态护栏清单

| 栈 | 检查维度 | 推荐载体与要点 |
|---|---|---|
| TS/Web | 模块隔离与单向通信 | 复用 ESLint `no-restricted-imports`（或 `dependency-cruiser`）；扩展 `eslint.config.*` 时**先保留原 `paths`/`patterns` 再追加**，禁覆盖。 |
| TS/Web | 环境变量与密钥防线 | [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs)：支持 `process.env`/`import.meta.env`/解构、3 态 Git `.env*`、`envIgnoreVars` 与 `secretSafePatterns`。 |
| Python | 分层依赖边界 | `import-linter` 或 `ruff`：锁定 `api`/`routes` → `services` → `domain`/`repositories` 单向依赖与环路检测。 |
| Python | 配置与迁移安全 | [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py)：扫描 `.env*`/YAML/TOML/INI 明文与 `secretSafePatterns`；校验 Alembic/Django 重复版本、多 `head` 与破坏性 DDL（Python 3.8+）。 |
| 通用 | 工程索引与标杆链路 | [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) / [`check_index_sync.py`](../assets/common/check_index_sync.py)；Strict ESLint/Ruff 仓忽略 `scripts/guardrails/**`。 |

# Engineering Guardrails 核心协议（语言无关）

定义跨栈统一的受检索引规范、分级交付矩阵、根部 `scripts/guardrails/` 精简脚本契约、最小挂载与安全回滚标准。

## 0. 分级交付矩阵（Lite vs Full）

| 维度 | 轻量档（Lite） | 完整档（Full） |
|---|---|---|
| 默认触发条件 | 活跃源码 `< 30` 文件的小仓，或已配成熟 SonarQube / ArchUnit / ESLint 边界 | 中大型演进仓、多模块 / Monorepo，或缺乏架构/密钥/迁移门禁 |
| 核心交付物 | 受检索引 + 最小索引校验（Java 用 [`IndexGuardrailTest.java.tpl`](../assets/java-microservice/IndexGuardrailTest.java.tpl)；非 Java 用 `check-runner.*` + `check-index-sync.*`）+ `AGENTS.md` 定界块 | 全套护栏（索引 + 环境/配置密钥 + 迁移不可变性 + 架构分层/事务规则）+ 基线棘轮 |
| 确认与冻结 | 态 2 确认时推荐；不强加未请求的静态边界框架 | 态 2 确认时推荐；存量债务用只读基线冻结隔离 |

## 1. 脚本体系边界（仅非 Java 或混合 Monorepo 仓库使用）

```text
<gitRoot>/scripts/guardrails/
├── check-runner.mjs | check_runner.py     # 仓库根唯一总入口（二选一，禁多子工程重复拷贝）
├── checks/check-index-sync.*              # 必选索引检查（无状态检查，不配基线）
├── checks/check-env-parity.mjs            # Full 档 Node：环境变量对账与 .env* 密钥扫描
├── checks/check_config_and_migrations.py  # Full 档 Python：配置密钥 + Alembic/Django 迁移校验
├── baselines/<unit-stem>.baseline.txt     # 仅存量历史债务较多的检查按需使用
└── baselines/migrations.checksums.txt     # Python 迁移不可变性校验清单（rel/path=sha256）
```

- **样板选用与版本追踪**：Node >= 18 用 [`check-runner.mjs`](../assets/common/check-runner.mjs) + [`check-index-sync.mjs`](../assets/common/check-index-sync.mjs) + [`check-env-parity.mjs`](../assets/common/check-env-parity.mjs)；Python >= 3.8 用 [`check_runner.py`](../assets/common/check_runner.py) + [`check_index_sync.py`](../assets/common/check_index_sync.py) + [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py)（均自注 `sys.path`，支持单跑）。Runner 与检查单元头部携带 `@guardrails-version 2.0` 注释，便于多仓版本盘点与升级。
- **安全与防假绿**：`gitRoot`（无 `.git` 的容器构建回退到 `projectRoot`）为实路径越界校验总边界；禁软链 `checks/`；单检查强制 `30s` 超时并清理整个子进程树；**Runner 与每个检查单元均强制 `0 checked` 返回非零错误（退出码 `2`）**，严禁空跑静默绿灯。

## 2. CLI、凭据脱敏与 `--prune-resolved` 棘轮

- **CLI 契约**：总入口响应无参默认校验（`0` 过 / `1` 违 / `2` 错/超时）、`--self-test`、`--only`、`--checks-dir`、`--update-baseline` 与 `--prune-resolved`（只删已修复条目，严禁冻结新违规）。子单元拒绝 `--only` / `--checks-dir` 及未知参数（退出码 `2`）；无状态子单元将总入口转发的 `--update-baseline` / `--prune-resolved` 视作正常校验。
- **基线与迁移清单增量纪律**：`baselines/migrations.checksums.txt` 采用 `rel/path=sha256`（LF 归一化），仅在缺失时由 `--update-baseline` 初始化（或追加新迁移），**绝不覆盖已归档迁移哈希**。增量重跑时**严禁对已有检查单元再运行 `--update-baseline`**，一律使用 `--prune-resolved`。
- **机械凭据脱敏**：Runner 内置 `redactSecrets` 自动抹除无引号/单双引号（含空格逗号）/JSON 键值、`Bearer`、URL 内嵌密码与完整多行 PEM 私钥正文；输出与基线仅含键名，严禁凭据片段。
- **3 态 Git `.env*` 扫描契约**：当存在 `.git` 时，先以 `git ls-files --error-unmatch` 判定是否已追踪（**已追踪必扫**，即使被 `.gitignore` 覆盖）；未追踪文件再以 `git check-ignore -q` 判定，仅**未追踪且被 gitignore 的本地 `.env*` 跳过**；未忽略 `.env*`、无 `.git` 或伪 `.git` 均**必扫**。
- **多重集基线（Multiset）**：按 `<rule-id>|<slash/rel/path>|<stable-anchor>` 计数匹配，同指纹下新增第 `N+1` 条违规必拦截。
- **单行诊断**：`[FAIL] <rule> <path>:<line> — <fact> | Fix: <action>`、`[PASS] <unit> (<checked> checked)`。

## 3. 受检工程索引（`engineering-index.md`）与定界块骨架

- **落点与预算**：已有 `docs/` 且无总索引强制门禁时放 `docs/ai-context/engineering-index.md`；否则登记到既有索引（并更新索引解析路径）或放 `scripts/guardrails/engineering-index.md`。严格 **`≤ 120` 行**，索引自身软链越界或含 `0` 条可校验项必须报错。
- **路径基准与计数哨兵**：`<!-- GUARDRAIL: golden-path=<rel> -->` 固定相对 **`gitRoot`/`projectRoot`**；普通 `[文](link)` 固定相对**索引文件所在目录**（跨子包回指根部 `specs/` 可写 `../../../specs/...`）；行内反引号与代码块内哨兵不计入校验。若使用 `<!-- GUARDRAIL: <key>=<N> -->` 计数哨兵，**须先在检查脚本的 `counters` 字典注册对应 key**，未知 key 必报错。

```markdown
<!-- minimal engineering-index.md skeleton -->
# Engineering Context Index
- Core Module: `src/main` -> [Module Doc](../arch.md)
- Golden Path: [Entry](../../src/app.ts) <!-- GUARDRAIL: golden-path=src/app.ts -->
- Gate: run `node scripts/guardrails/check-runner.mjs` before commit.
```

## 4. 最小挂载、`AGENTS.md` 骨架与安全回滚契约

存量挂载须保持幂等且可无损剥离，命中前置即止：① 默认构建测试流；② CI（不重复改已含 ① 的 CI；禁放宽 `permissions`，禁引未锁 hash Action）；③ 轻量 Hooks（`< 5s`）。
- **`package.json` 挂载**：使用独立 `"guardrails"` script key（JSON 严禁注释），按需由 `"verify"`/`"check"` 串接，不破坏原有脚本。
- **跨 Agent 锚点**：根 `AGENTS.md` 为唯一通用锚点并维护 `≤ 30` 行定界块；若仓库已有 `CLAUDE.md` 或 `GEMINI.md`，仅在末尾幂等追加单行指针（已存在则跳过）：
  `<!-- [engineering-guardrails] --> See [AGENTS.md](./AGENTS.md) for engineering guardrails.`

```markdown
<!-- BEGIN engineering-guardrails -->
- Architecture & consistency index: [engineering-index.md](docs/ai-context/engineering-index.md)
- Run guardrails: `<local verify cmd>`; Self-test (non-Java): `<runner --self-test>`
- Boundaries: never disable checks, leak secrets, or widen CI permissions.
<!-- END engineering-guardrails -->
```

- **安全回滚禁令**：**严禁 `git checkout -- .`、`git restore .`、`git reset --hard` 或 `git clean`**，必须列明「删除本次新增文件清单 + 剔除 `[engineering-guardrails]` 标记块 / `"guardrails"` script」。
- **核验单 7 项**：① 准入判定、选定档位（Lite/Full 及依据）与事前脏工作区快照；② 业务/生产 `git diff=0` 证明；③ 新增单元与索引清单；④ 存量挂载清单；⑤ 自证（`--self-test` / Java 原生测试）、默认校验与原测试前后对比；⑥ 扩充说明；⑦ 精确无损回滚指令。

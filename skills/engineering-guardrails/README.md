# Engineering Guardrails Skill

面向演进中软件工程的外挂治理 Skill：不侵入业务代码、不绑定开发工作流，通过语言原生测试与精简根部检查脚本，为工程建立跨人工、模型与 Harness 一致的结构安全网与受检上下文锚点（统一落盘根 `AGENTS.md`，并在既有 `CLAUDE.md` / `GEMINI.md` 补单行指针），兼容 Antigravity、Claude Code、Codex 与 Cursor。

## 目录结构

```text
engineering-guardrails/
├── SKILL.md                                     # 主控规则与路由（仅显式调用）
├── agents/
│   └── openai.yaml                              # Codex 显式调用清单（allow_implicit_invocation: false）
├── references/
│   ├── protocol.md                              # 核心协议（根脚本、脱敏、--prune-resolved、索引、安全回滚）
│   ├── java-microservice.md                     # Java 后端/微服务指南（原生 JUnit 承载，含离线/JDK8/JUnit4 降级）
│   └── ts-python-stacks.md                      # TypeScript / Web / Monorepo / Python 生态护栏指南
├── assets/
│   ├── common/
│   │   ├── check-runner.mjs                     # Node >=18 唯一根 Runner（含脱敏、防逃逸、--prune-resolved）
│   │   ├── check-index-sync.mjs                 # Node 索引校验起手样板
│   │   ├── check-env-parity.mjs                 # Node BaselineRatchet + --prune-resolved 起手样板
│   │   ├── check_runner.py                      # Python >=3.8 唯一根 Runner（与 Node 对齐）
│   │   ├── check_index_sync.py                  # Python 索引校验起手样板（支持独立单跑）
│   │   └── check_config_and_migrations.py       # Python 配置密钥 + Alembic/Django 迁移校验
│   └── java-microservice/
│       ├── IndexGuardrailTest.java.tpl          # Lite 档零依赖原生 JUnit 索引校验模板
│       ├── ArchitectureGuardrailTest.java.tpl   # Checkstyle / JDK 8+ 安全 ArchUnit 1.4.1 模板
│       └── RepoGuardrailTest.java.tpl           # Full 档零依赖多模块原生 JUnit 索引 + 密钥 + Flyway 校验模板
└── tests/
    └── verify-skill.mjs                         # 跨平台自检、javac 11 实编、Java 行为测试与 E2E 回归脚本
```

## 使用与自检

- **跨 Agent 安装与一致锚点**：通过 `npx skills add dongjiajun/nothyri-skills@engineering-guardrails` 安装；落盘后以目标仓库根 `AGENTS.md` 作为跨 Antigravity / Claude Code / Codex / Cursor 统一门禁入口。
- **用于目标工程**：在目标仓库输入 `/engineering-guardrails`（二次增量补充请明确附带增量改造授权，且严禁对已有检查单元再跑 `--update-baseline`）。
- **分级落地（Lite / Full）**：默认依据仓库源码规模与既有门禁自动推荐 **Lite 轻量档**（源码 `< 30` 文件或已有成熟边界工具：受检索引 + 最小索引校验 + `AGENTS.md` 定界块）或 **Full 完整档**（全套护栏 + 基线棘轮），亦可在调用时显式指定档位。
- **新增工程方向**：在 `references/` 新增 `<stack>.md`，并在 [SKILL.md](./SKILL.md) 路由区补一条指针。
- **修改后自检**：全局目录通过目录联接实时映射本仓库，改动即时生效；运行：
  ```powershell
  node tests/verify-skill.mjs --self-test --check-links
  # 仅首次换机部署需要执行一次全局联接挂载：
  node tests/verify-skill.mjs --install-links
  ```

# Engineering Guardrails Skill (v3.0)

面向演进中软件工程的外挂治理 Skill：不侵入业务代码、不绑定开发工作流，通过确定性 CLI [`guardrails.mjs`](./assets/tools/guardrails.mjs) 配合语言原生测试与精简根部检查脚本，为工程建立跨人工、模型与 Harness 一致的结构安全网与受检上下文锚点（合并接入根 `AGENTS.md`，并在既有 `CLAUDE.md` / `GEMINI.md` 补单行指针），兼容 Antigravity、Claude Code、Codex 与 Cursor。

## 目录结构

```text
engineering-guardrails/
├── SKILL.md                                     # 主控规则与路由（仅显式调用，<= 80 行）
├── agents/
│   └── openai.yaml                              # Codex 显式调用清单（allow_implicit_invocation: false）
├── references/
│   ├── protocol.md                              # 核心协议（CLI、manifest、去重、--fix/--warn、合并策略与安全回滚）
│   ├── java-microservice.md                     # Java 后端/微服务指南（5 模块化模板、特性裁剪、LF 与降级）
│   ├── ts-python-stacks.md                      # TypeScript / Web / Monorepo / Python 生态护栏指南
│   └── manual.md                                # 无 Node >= 18 环境的离线手工兜底指南
├── assets/
│   ├── tools/
│   │   └── guardrails.mjs                       # v3 确定性脚手架 CLI（doctor/install/adopt/upgrade/status/remove）
│   ├── common/
│   │   ├── check-runner.mjs                     # Node >=18 唯一根 Runner（支持 --warn / --fix / manifest）
│   │   ├── check-index-sync.mjs                 # Node 索引校验样板（glob counters + --fix）
│   │   ├── check-env-parity.mjs                 # Node 动态 workspace 发现 + BaselineRatchet + --fix
│   │   ├── check_runner.py                      # Python >=3.8 唯一根 Runner（与 Node 对齐）
│   │   ├── check_index_sync.py                  # Python 索引校验样板（glob counters + --fix）
│   │   └── check_config_and_migrations.py       # Python 配置密钥 + Alembic/Django 迁移校验 + --fix
│   └── java-microservice/
│       ├── GuardrailSupport.java.tpl            # 公共底座（repoRoot、manifest、warn/fix、glob 计数、LF SHA-256）
│       ├── IndexGuardrailTest.java.tpl          # 纯 Java 索引校验与 -Dguardrails.fix=true 模板
│       ├── ConfigSecretGuardrailTest.java.tpl   # 零依赖多模块 YAML/Properties 密钥扫描模板
│       ├── MigrationGuardrailTest.java.tpl      # Flyway 版本/DDL 不可变性与 -Dguardrails.fix=true 模板
│       └── ArchitectureGuardrailTest.java.tpl   # ArchUnit 1.4.1（支持 feature 裁剪与 warn 模式）
└── tests/
    └── verify-skill.mjs                         # 跨平台自检、javac 实编、行为测试与 E2E 回归脚本
```

## v3.0 核心能力与使用

- **确定性生命周期管理（`guardrails.mjs`）**：通过 `doctor`（只读探测、工具复用与冲突分析）、`install`（新仓初始化）、`adopt`（旧版护栏无损接管）、`upgrade`（保留手改托管文件或 `--force` 升级）、`status` 与 `remove`（仅清理 `managed`，保留 `owned`）管理工程护栏。
- **资产隔离与观察期**：通过 `.guardrails/manifest.json` 区分托管文件（`managed`）与项目自有资产（`owned`：基线、白名单、ArchUnit store、索引）；支持 `mode: "warn"`（`--warn` / `-Dguardrails.mode=warn`）观察期与 `--fix`（`-Dguardrails.fix=true`）安全自愈。
- **跨 Agent 安装与一致锚点**：通过 `npx skills add dongjiajun/nothyri-skills@engineering-guardrails` 安装；在目标仓库输入 `/engineering-guardrails` 触发。
- **修改后自检**：全局目录通过目录联接实时映射本仓库，改动即时生效；运行：
  ```powershell
  node tests/verify-skill.mjs --self-test --check-links
  # 仅首次换机部署需要执行一次全局联接挂载：
  node tests/verify-skill.mjs --install-links
  ```

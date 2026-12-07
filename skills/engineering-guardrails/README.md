# Engineering Guardrails Skill (v3.1)

面向演进中软件工程的外挂治理 Skill：不侵入业务代码、不绑定开发工作流，通过确定性 CLI [`guardrails.mjs`](./assets/tools/guardrails.mjs) 配合语言原生测试与精简根部检查脚本，为工程建立跨人工、模型与 Harness 一致的结构安全网与受检上下文锚点（合并接入根 `AGENTS.md`，并在既有 `CLAUDE.md` / `GEMINI.md` 补单行指针），兼容 Antigravity、Claude Code、Codex 与 Cursor。

## 目录结构

```text
engineering-guardrails/
├── SKILL.md                                     # 主控规则与路由（仅显式调用，<= 80 行）
├── agents/
│   └── openai.yaml                              # Codex 显式调用清单（allow_implicit_invocation: false）
├── references/
│   ├── protocol.md                              # 核心协议（CLI、通道、密管分流、manifest、合并策略与回滚）
│   ├── java-microservice.md                     # Java / Spring Boot 多模块指南（5 模板、局部强验与密管兼容）
│   ├── ts-python-stacks.md                      # TypeScript / Web / Monorepo / Python 生态护栏指南
│   └── manual.md                                # 无 Node >= 18 环境的离线手工兜底指南
├── assets/
│   ├── tools/
│   │   └── guardrails.mjs                       # v3.1 确定性脚手架 CLI（通道判定、密文嗅探与全生命周期管理）
│   ├── common/
│   │   ├── check-runner.mjs                     # Node >=18 唯一根 Runner（支持 --warn / --enforce / --fix）
│   │   ├── check-index-sync.mjs                 # Node 索引校验样板（glob counters + --fix）
│   │   ├── check-env-parity.mjs                 # Node 动态 workspace + secretSafePatterns + --fix
│   │   ├── check_runner.py                      # Python >=3.8 唯一根 Runner（与 Node 对齐）
│   │   ├── check_index_sync.py                  # Python 索引校验样板（glob counters + --fix）
│   │   └── check_config_and_migrations.py       # Python 配置密钥（secretSafePatterns）+ 迁移校验 + --fix
│   └── java-microservice/
│       ├── GuardrailSupport.java.tpl            # 公共底座（repoRoot、manifest、secretSafePatterns、warn/fix）
│       ├── IndexGuardrailTest.java.tpl          # 纯 Java 索引校验与 -Dguardrails.fix=true 模板
│       ├── ConfigSecretGuardrailTest.java.tpl   # 零依赖 YAML/Properties 密钥扫描（内置 ENC=() 等与正则扩展）
│       ├── MigrationGuardrailTest.java.tpl      # Flyway 版本/DDL 不可变性与 -Dguardrails.fix=true 模板
│       └── ArchitectureGuardrailTest.java.tpl   # ArchUnit 1.4.1（支持 feature 裁剪与 warn 模式）
└── tests/
    └── verify-skill.mjs                         # 跨平台自检、javac 实编、行为测试与 E2E 回归脚本
```

## v3.1 核心能力与使用

- **三通道执行载体（`local` / `existing-test` / `ci`）与一键转正**：无 CI 审批时默认 `local` 或搭现有 `mvn test` 便车（`existing-test` + `mode: "warn"`，ArchUnit 未建 store 亦降级 `[WARN]`）；本地用 `--enforce` / `-Dguardrails.mode=enforce` 强验，稳定后 `guardrails.mjs promote` 一键转正。
- **企业密管分流与存量 Flyway 安全建账**：四端一致识别 `ENC(...)`/`ENC=(...)`/`SM4(...)`/`{cipher}`/`kms://`/`vault://` 与占位词，`doctor` 跨栈嗅探未知密文形态并推荐 `secretSafePatterns`；存量 Flyway 历史 SQL 支持 `-Dguardrails.bootstrap=true` 一次性建账而不改动历史文件。
- **全生命周期与无痕卸载（`guardrails.mjs`）**：通过 `doctor` / `install` / `adopt` / `upgrade` / `promote` / `status` / `remove` 隔离 `managed` 与 `owned`；默认精简落盘（裁剪大段自检代码，可用 `--include-full-selftest` 保留），自动幂等维护 `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`package.json` 及可选 `--install-git-hook` 并在 `remove` 时干净摘除。
- **多生态支持**：覆盖 Java 多模块（递归 Maven `<modules>`、Gradle `libs.versions.toml`、公共根包提取）、Node/TS（`envIgnoreVars`、`srcDirs`）、Python 3.8+，以及 Go/Rust/.NET 索引与原生门禁提示。
- **跨 Agent 安装与自检**：通过 `npx skills add dongjiajun/nothyri-skills@engineering-guardrails` 安装；在目标仓库输入 `/engineering-guardrails` 触发。改动后运行：
  ```powershell
  node tests/verify-skill.mjs --self-test --check-links
  # 无 JDK 环境快速验证：node tests/verify-skill.mjs --self-test --skip-java
  # 仅首次换机部署需要执行一次全局联接挂载：
  node tests/verify-skill.mjs --install-links
  ```

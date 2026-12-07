# nothyri-skills

个人 Agent Skills 集合仓库，采用标准 `skills/<skill-name>/` 结构，通过 `npx skills add` 与根 `AGENTS.md` 通用锚点实现跨 Antigravity、Claude Code、Codex（含 `agents/openai.yaml` 显式调用配置）与 Cursor 的一致协同体验。

## 目录结构

```text
nothyri-skills/
├── .gitignore
├── README.md
└── skills/
    └── engineering-guardrails/
        ├── SKILL.md
        ├── README.md
        ├── agents/
        │   └── openai.yaml
        ├── references/
        │   ├── protocol.md
        │   ├── java-microservice.md
        │   ├── ts-python-stacks.md
        │   └── manual.md
        ├── assets/
        │   ├── tools/
        │   │   └── guardrails.mjs
        │   ├── common/
        │   └── java-microservice/
        │       ├── GuardrailSupport.java.tpl
        │       ├── IndexGuardrailTest.java.tpl
        │       ├── ConfigSecretGuardrailTest.java.tpl
        │       ├── MigrationGuardrailTest.java.tpl
        │       └── ArchitectureGuardrailTest.java.tpl
        └── tests/
```

## Skills 清单

| Skill | 说明 | 文档 |
|---|---|---|
| `engineering-guardrails` | 面向演进中软件工程的外挂治理 Skill（v3.1）：提供确定性脚手架 `guardrails.mjs`（`doctor`/`install`/`adopt`/`upgrade`/`promote`/`status`/`remove`）、三通道载体（`local`/`existing-test`/`ci`）、精简落盘与锚点双向管理、企业密管 `secretSafePatterns` 分流、Java 存量 Flyway `-Dguardrails.bootstrap=true` 与 ArchUnit `warn` 兜底，支持 Java/Node/Python/Go/Rust/.NET（无 Node >= 18 时提供 `manual.md` 离线兜底）。 | [SKILL.md](./skills/engineering-guardrails/SKILL.md) · [README.md](./skills/engineering-guardrails/README.md) |

## 安装与使用

通过 Skills CLI 安装全套或指定 Skill（兼容 Antigravity / Claude Code / Codex / Cursor）：

```bash
npx skills add dongjiajun/nothyri-skills
# 或仅安装 engineering-guardrails
npx skills add dongjiajun/nothyri-skills@engineering-guardrails
```

如需在本地通过目录联接挂载到全局 Skill 目录（可选）：

```powershell
node skills/engineering-guardrails/tests/verify-skill.mjs --install-links
```

## 自检

修改或更新 Skill 后运行自检：

```powershell
node skills/engineering-guardrails/tests/verify-skill.mjs --self-test --check-links
```

# 无 Node >= 18 离线手工兜底指南（Manual Fallback）

当目标环境缺少 `Node >= 18`（如纯 Python 容器或纯 Java 离线构建机）无法运行 [`guardrails.mjs`](../assets/tools/guardrails.mjs) 时，按本手册手工执行等价的探测、选板、裁剪、挂载与安全回滚流程。

## 1. 事前准入与环境盘点

1. **快照留痕**：执行 `git status --porcelain` 记录事前脏文件。
2. **态位判定**：
   - **态 1（终止）**：顶层 `README*` 明确声明 `Archived` / `Deprecated` / `Read-Only` / `Frozen`，或无构建配置与可维护源码 → 立即停止，零写入。
   - **态 2（单次确认）**：已存在 `AGENTS.md` / 既有护栏 / 未提交改动 / `>12` 月无非 bot 提交 → 列出发现与推荐档位（Lite/Full + `warn`/`enforce`）单次确认。
3. **盘点已有工具（贯彻 One-Check-One-Owner）**：
   - 检查是否存在文档/链接检查脚本、`import-linter`/`ruff`、`checkstyle`/`spotbugs`/既有 `*Boundary*Test`。
   - **去重原则**：混合仓仅在根部保留一套 `scripts/guardrails/check_runner.py`；若已有根部索引检查，Java 侧不拷贝 `IndexGuardrailTest`。

## 2. 按栈手工拷贝与模板裁剪

### 2.1 纯 Python 或 Python 主导仓（Python >= 3.8）

1. 在 `<repoRoot>/scripts/guardrails/` 下创建目录结构：
   - 拷贝 [`check_runner.py`](../assets/common/check_runner.py) 至 `scripts/guardrails/check_runner.py`。
   - Lite 档仅拷贝 [`check_index_sync.py`](../assets/common/check_index_sync.py) 至 `scripts/guardrails/checks/`。
   - Full 档追加 [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py) 至 `scripts/guardrails/checks/`。
2. 确认所有拷贝文件顶部包含 `@guardrails-version 3.0.0` 与 `@guardrails-managed`。

### 2.2 纯 Java 或后端服务仓（JDK 8+）

1. **定位模块与包名**：单模块放 `src/test/java/<pkg>/guardrails/`；多模块必须放 `<packaging>jar</packaging>` 验证/装配模块，禁止放 `<packaging>pom</packaging>` 父模块。
2. **按需拷贝模板**（将 `{{ROOT_PACKAGE}}` 替换为真实根包名）：
   - 必选公共底座：[`GuardrailSupport.java.tpl`](../assets/java-microservice/GuardrailSupport.java.tpl) → `GuardrailSupport.java`。
   - 索引（仅纯 Java 且无根 Runner 时）：[`IndexGuardrailTest.java.tpl`](../assets/java-microservice/IndexGuardrailTest.java.tpl) → `IndexGuardrailTest.java`。
   - Full 档按需拷贝：[`ConfigSecretGuardrailTest.java.tpl`](../assets/java-microservice/ConfigSecretGuardrailTest.java.tpl)、[`MigrationGuardrailTest.java.tpl`](../assets/java-microservice/MigrationGuardrailTest.java.tpl)（存在 Flyway 时）、[`ArchitectureGuardrailTest.java.tpl`](../assets/java-microservice/ArchitectureGuardrailTest.java.tpl)（支持 JUnit 5 且可用 ArchUnit 时）。
3. **手工裁剪未使用的特性块**：
   在 `ArchitectureGuardrailTest.java` 中查找 `// guardrails:feature <name>` 与紧随的 `// guardrails:end` 块（`<name>` 为 `feign`、`dubbo`、`grpc`、`http-exchange`）：
   - 若项目未使用对应框架，**整段删除**标记起止行之间的代码（注意 `dubbo` 含 `JavaField` import 块，须一并删净以免 `-Xlint:all` 报 unused import）。
   - 将连续 3 个以上空行压缩为 2 个空行。
4. 若使用 ArchUnit，写入 `src/test/resources/archunit.properties`（双 `false` 只读）与 `.gitattributes` LF 规则（见 [`java-microservice.md`](./java-microservice.md)）。

## 3. 手工创建 `.guardrails/manifest.json`

在 `<repoRoot>/.guardrails/manifest.json` 记录托管清单、观察期模式与默认关闭的计数器，以便 Python/Java Runner 识别 `mode` 与 `counters`：

```json
{
  "skillVersion": "3.0.0",
  "tier": "full",
  "mode": "warn",
  "managed": {
    "scripts/guardrails/check_runner.py": "manual",
    "scripts/guardrails/checks/check_index_sync.py": "manual"
  },
  "owned": [
    "scripts/guardrails/baselines/**",
    "docs/ai-context/engineering-index.md"
  ],
  "counters": {}
}
```

> 提示：若手工创建 `manifest.json`，`managed` 中需按实际落地路径填写（Java 路径形如 `<module>/src/test/java/<pkg>/guardrails/GuardrailSupport.java`）；`counters` 保持 `{}`，不启用未注册计数哨兵。

## 4. 索引编写、合并 `AGENTS.md` 与自证

1. **编写索引**：挑选 1–3 条稳定高层 Golden Path 创建 `docs/ai-context/engineering-index.md`（`<= 120` 行，无本机绝对路径，无未注册计数语法）。
2. **合并 `AGENTS.md`**：跟随原文件语言；有验证表格则追加一行校验命令；无表格则末尾追加 `BEGIN/END engineering-guardrails` 定界块；`CLAUDE.md`/`GEMINI.md` 仅补单行指针。
3. **运行自证**：
   - Python 仓：`python -B scripts/guardrails/check_runner.py --self-test`，随后 `python -B scripts/guardrails/check_runner.py`（需要对齐迁移校验和时加 `--fix`）。
   - Java 仓：`mvn test` / `gradle test`（观察期验证后可切 `mode: "enforce"`）。

## 5. 安全手工回滚

严禁使用 `git checkout -- .`、`git restore .`、`git reset --hard` 或 `git clean`。回滚时仅执行：
1. 删除 `.guardrails/manifest.json` 中 `managed` 列出的文件（保留 `owned` 基线/白名单/索引，除非确认全量清除）。
2. 剔除 `AGENTS.md` 中带 `[engineering-guardrails]` 的表格行或 `BEGIN/END` 定界块，以及 `CLAUDE.md`/`GEMINI.md` 末尾单行指针。

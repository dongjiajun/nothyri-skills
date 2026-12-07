# 无 Node >= 18 离线手工兜底指南（Manual Fallback）

当目标环境缺少 `Node >= 18`（如纯 Python 容器或纯 Java 离线构建机）无法运行 [`guardrails.mjs`](../assets/tools/guardrails.mjs) 时，按本手册手工执行等价的探测、通道判定、模板裁剪、挂载与安全回滚流程。

## 1. 事前准入、通道判定与环境盘点

1. **快照留痕**：执行 `git status --porcelain` 记录事前脏文件。
2. **态位判定**：
   - **态 1（终止）**：顶层 `README*` 明确声明 `Archived`/`Deprecated`/`Read-Only`/`Frozen`，或无构建配置与可维护源码 → 立即停止，零写入。
   - **态 2（单次确认）**：已有 `AGENTS.md`/护栏、未提交改动、`>12` 月无非 bot 提交，或存在自定义加密占位（如 `ENC=()`、`CORP_KEY:...`）→ 列出通道、启用项与 `secretSafePatterns` 建议单次确认。
3. **执行通道判定**：无 CI 审批默认 `local`（仅落索引与轻量本地护栏）；现有 CI 已默认跑 `mvn test`/`pytest` 则选 `existing-test`（`mode: "warn"` 保 CI 绿灯，本地加 `-Dguardrails.mode=enforce` / `--enforce` 强验）；获 CI 授权选 `ci`。
4. **密管分流与去重**：命中自研密文/引用格式时写入 `manifest.json#secretSafePatterns` 或跳过对应密钥检查（**严禁把合规密文冻结进基线/allowlist**）；混合仓仅在根部保留一套 Runner 并跳过 `IndexGuardrailTest`。

## 2. 按栈手工拷贝与模板裁剪

### 2.1 纯 Python 或 Python 主导仓（Python >= 3.8）

1. 在 `<repoRoot>/scripts/guardrails/` 创建目录结构：
   - 拷贝 [`check_runner.py`](../assets/common/check_runner.py) 至 `scripts/guardrails/check_runner.py`。
   - 仅索引/轻量通道拷贝 [`check_index_sync.py`](../assets/common/check_index_sync.py) 至 `scripts/guardrails/checks/`；Full 档追加 [`check_config_and_migrations.py`](../assets/common/check_config_and_migrations.py)。
2. 确认所有拷贝文件顶部包含 `@guardrails-version 3.1.0` 与 `@guardrails-managed`。

### 2.2 纯 Java / Spring Boot 仓（JDK 8+）

1. **定位主装配模块与包名**：优先放带 `@SpringBootApplication` 或含 `archunit` 的 **`<packaging>jar</packaging>` 装配/验证模块**的 `src/test/java/<pkg>/guardrails/`，禁放 `<packaging>pom</packaging>` 父模块；多模块仓 `<pkg>` 应取各业务模块的**公共包前缀**（如 `com.corp`）。
2. **按需拷贝模板**（将 `{{ROOT_PACKAGE}}` 替换为公共根包名）：
   - 必选公共底座：[`GuardrailSupport.java.tpl`](../assets/java-microservice/GuardrailSupport.java.tpl) → `GuardrailSupport.java`。
   - 索引（仅纯 Java 且无根 Runner 时）：[`IndexGuardrailTest.java.tpl`](../assets/java-microservice/IndexGuardrailTest.java.tpl) → `IndexGuardrailTest.java`。
   - 按通道/档位选用：[`ConfigSecretGuardrailTest.java.tpl`](../assets/java-microservice/ConfigSecretGuardrailTest.java.tpl)、[`MigrationGuardrailTest.java.tpl`](../assets/java-microservice/MigrationGuardrailTest.java.tpl)（存在 Flyway 时）、[`ArchitectureGuardrailTest.java.tpl`](../assets/java-microservice/ArchitectureGuardrailTest.java.tpl)（JUnit 5 且可用 ArchUnit 时）。
3. **手工裁剪未使用的特性块**：
   在 `ArchitectureGuardrailTest.java` 中查找 `// guardrails:feature <name>` 与 `// guardrails:end`（`<name>` 为 `feign`、`dubbo`、`grpc`、`http-exchange`），整段删除未启用块（含 `dubbo` 的 `JavaField` import），并将 3 个以上连续空行压为 2 个。
4. 若使用 ArchUnit，写入 `src/test/resources/archunit.properties`（双 `false` 只读，记为 `owned`）与 `.gitattributes` LF 规则（见 [`java-microservice.md`](./java-microservice.md)）；若存量 Flyway 含历史破坏性 DDL，首次用 `-Dguardrails.bootstrap=true` 建账（**严禁改历史 SQL**）。

## 3. 手工创建 `.guardrails/manifest.json`

在 `<repoRoot>/.guardrails/manifest.json` 记录托管清单、通道、观察期模式与自定义安全密钥正则：

```json
{
  "skillVersion": "3.1.0",
  "channel": "existing-test",
  "tier": "full",
  "mode": "warn",
  "secretSafePatterns": [],
  "managed": {
    "scripts/guardrails/check_runner.py": "manual"
  },
  "owned": [
    "scripts/guardrails/baselines/**",
    "docs/ai-context/engineering-index.md"
  ],
  "counters": {}
}
```

## 4. 索引编写、合并 `AGENTS.md` 与自证

1. **编写索引**：挑选 1–3 条核心 Golden Path 创建 `docs/ai-context/engineering-index.md`（`<= 120` 行），写明模块边界禁忌、密管约定与本地一键强验命令（`counters` 保持 `{}`）。
2. **合并 `AGENTS.md`**：跟随原语言；有验证表追加一行；否则末尾追加 `BEGIN/END engineering-guardrails` 定界块；`CLAUDE.md`/`GEMINI.md` 仅补单行指针。
3. **运行自证**：
   - Python 仓：`python -B scripts/guardrails/check_runner.py --self-test`，随后 `python -B scripts/guardrails/check_runner.py --enforce`。
   - Java 仓：`mvn -pl <moduleDir> -am test -Dtest=*GuardrailTest -DfailIfNoTests=false -Dguardrails.mode=enforce`（或单模块 `mvn test -Dtest=*GuardrailTest -Dguardrails.mode=enforce`）。

## 5. 安全手工回滚

严禁使用 `git checkout -- .`、`git restore .`、`git reset --hard` 或 `git clean`。回滚时仅执行：
1. 删除 `.guardrails/manifest.json` 中 `managed` 列出的文件（保留 `owned` 基线/白名单/索引）。
2. 剔除 `AGENTS.md` 中带 `[engineering-guardrails]` 的表格行或 `BEGIN/END` 定界块，以及 `CLAUDE.md`/`GEMINI.md` 末尾单行指针。

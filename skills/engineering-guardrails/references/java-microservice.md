# Java / Spring Boot 多模块工程指南（v3.1）

适用于 Maven / Gradle 构建的 Java 后端与 Spring Boot 微服务仓库。v3.1 针对企业生产仓提供递归多模块探测、公共根包提取、`warn` 模式安全兜底、历史 Flyway 安全建账与企业密管兼容。

## 1. 模块化 5 模板与按需选用（One-Check-One-Owner）

| 模板 | 职责与触发条件 | 依赖与特性 |
|---|---|---|
| [`GuardrailSupport.java.tpl`](../assets/java-microservice/GuardrailSupport.java.tpl) | 公共底座（`repoRoot`、`manifest`、`secretSafePatterns`、`warn`/`fix`/`bootstrap` 判定、LF SHA-256） | 零外部依赖，JDK 8+ |
| [`IndexGuardrailTest.java.tpl`](../assets/java-microservice/IndexGuardrailTest.java.tpl) | 索引链接、`golden-path` 与受管计数器校验；**仅纯 Java 仓启用**（混合仓已由根 Runner 持有时跳过） | 支持 `-Dguardrails.fix=true` |
| [`ConfigSecretGuardrailTest.java.tpl`](../assets/java-microservice/ConfigSecretGuardrailTest.java.tpl) | 多文档 YAML/Properties 密钥扫描；跳过 `*-example/sample/template.*` 与占位词，兼容 `ENC=(...)` 及 `secretSafePatterns` | 零外部依赖，JDK 8+ |
| [`MigrationGuardrailTest.java.tpl`](../assets/java-microservice/MigrationGuardrailTest.java.tpl) | Flyway 版本归一化、去注释 DDL 检查与 LF SHA-256 清单；存量首次支持 `-Dguardrails.bootstrap=true` | 支持 `bootstrap` 与 `fix` |
| [`ArchitectureGuardrailTest.java.tpl`](../assets/java-microservice/ArchitectureGuardrailTest.java.tpl) | 不相交分层（含 `Runtime`）、实体隔离、3 跳 `@Transactional` 远程调用链与非托管线程池检测 | JUnit 5 + `archunit-junit5:1.4.1` |

## 2. 多模块探测、公共根包与 `existing-test` 零审批跑法

- **递归模块与 Gradle Version Catalog**：`guardrails.mjs` 递归解析多层 Maven `<modules>` 及 `gradle/libs.versions.toml`；多个 Spring Boot 主应用模块时触发 `MULTI_APP_JAVA_REPO` 确认。
- **公共根包与主装配落点**：测试代码落在评分最高的可运行 `<packaging>jar</packaging>` 主装配模块；`rootPackage` 自动取各业务模块最长公共包前缀（如 `com.corp`，避免仅扫 `com.corp.app` 漏掉 `common`/`domain`）。
- **搭现有 CI `mvn test` 便车（`existing-test`）**：`manifest.json` 设 `"mode": "warn"` 保现有流水线绿灯；`ArchitectureGuardrailTest` 在 `warn` 模式下同时将 ArchUnit `ViolationStore`/未初始化异常降级为 `[WARN]`。
- **AI/开发者本地一键强验**：
  - 单模块 Maven：`mvn test -Dtest=*GuardrailTest -Dguardrails.mode=enforce`
  - 多模块 Maven：`mvn -pl <moduleDir> -am test -Dtest=*GuardrailTest -DfailIfNoTests=false -Dguardrails.mode=enforce`
  - Gradle：`./gradlew [:<mod>:]test --tests "*.guardrails.*" -Dguardrails.mode=enforce`
- **特性裁剪与降级**：`// guardrails:feature feign|dubbo|grpc|http-exchange` 按探测自动裁剪；无 ArchUnit 依赖报 `ARCHUNIT_DEP_MISSING` 时在单次确认中决定加测试依赖或 `--disable java-arch`；JUnit 4 仓替换为 `org.junit.Test`/`Assert`。

## 3. 存量 Flyway 建账、密管适配与 ArchUnit 维护

- **存量 Flyway 安全建账（严禁改历史 SQL）**：`guardrails.mjs install` 不会预先生成 `guardrails-migration-checksums.txt`。若历史已上线 SQL 含 `DROP TABLE`/`TRUNCATE`，首次建账时运行一次 `mvn -pl <mod> -am test -Dtest=MigrationGuardrailTest -Dguardrails.bootstrap=true`（**仅在清单为空时有效**，原样归档全部存量校验和）；此后新增安全迁移用 `-Dguardrails.fix=true` 追加。
- **企业密文/引用格式**：内置放行 `ENC(...)`/`ENC=(...)`/`ENC[...]`/`SM4(...)`/`{cipher}`/`kms://`/`vault://`/`nacos://`/`apollo://` 与 `changeme`/`placeholder`；自研格式配置 `manifest#secretSafePatterns`（或 `--safe-secret-pattern`），正则非法 fail-closed；全托管密管可用 `--disable java-config`。**严禁**将合规密文写入 `guardrails-config-allowlist.txt`。
- **ArchUnit 分层与 Store 维护**：`install`/`adopt` 启用 `java-arch` 时自动创建 `owned` 文件 `src/test/resources/archunit.properties`（默认双 `false` 只读）。分层采用互斥谓词，`Persistence` 允许被 `Service` 与 `Runtime`（`..config..`/`..security..`/`..job..`/`..scheduler..`/`..listener..`/`..infrastructure..`）访问，避免 DDD `..domain.repository..` 重叠报错。首次建库临时放开 `allowStoreCreation`/`Update=true` 后立即锁回双 `false`。
- **`.gitattributes` 与静态门禁**：补充 `**/guardrails-archunit-store/** text eol=lf`；Checkstyle/SpotBugs/PMD 仓排除 `guardrails/**`；Docker 仅 `COPY src` 时索引放 `src/test/resources/engineering-index.md`。

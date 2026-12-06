# Java 后端 / 微服务工程指南（v3.0）

适用于 Maven / Gradle 构建的 Java 后端与微服务仓库。v3 将原单体测试拆分为**公共底座 + 4 个模块化原生 JUnit 测试模板**，全部保持 JDK 8+ 兼容，不跨 JVM 桥接脚本。

## 1. 模块化 5 模板与按需选用（One-Check-One-Owner）

| 模板 | 职责与触发条件 | 依赖与特性 |
|---|---|---|
| [`GuardrailSupport.java.tpl`](../assets/java-microservice/GuardrailSupport.java.tpl) | 必选公共底座（`repoRoot` 定位、manifest 解析、`--fix`/`warn` 判定、glob 计数与字节级 LF SHA-256） | 零外部依赖，JDK 8+ |
| [`IndexGuardrailTest.java.tpl`](../assets/java-microservice/IndexGuardrailTest.java.tpl) | 索引链接、`golden-path` 与受管计数器校验；**仅纯 Java 仓启用**（混合仓已由根 Runner 持有时跳过） | 支持 `-Dguardrails.fix=true` 对齐计数 |
| [`ConfigSecretGuardrailTest.java.tpl`](../assets/java-microservice/ConfigSecretGuardrailTest.java.tpl) | 多文档 YAML/Properties 密钥扫描（流式映射、块标量、JDBC/URL 凭据、allowlist 白名单） | 零外部依赖，JDK 8+ |
| [`MigrationGuardrailTest.java.tpl`](../assets/java-microservice/MigrationGuardrailTest.java.tpl) | Flyway 版本重复/前缀归一化、去注释 DDL 检查与 LF SHA-256 不可变清单 | 支持 `-Dguardrails.fix=true` 追加新迁移哈希 |
| [`ArchitectureGuardrailTest.java.tpl`](../assets/java-microservice/ArchitectureGuardrailTest.java.tpl) | 分层隔离、实体隔离、3 跳 `@Transactional` 远程调用链与非托管线程池检测 | JUnit 5 + `archunit-junit5:1.4.1` |

> 注：旧版单体 `RepoGuardrailTest` 已退役；执行 `guardrails.mjs adopt` 会自动迁移为上述模块化单元并清理旧单体文件。

## 2. 落点、特性裁剪与运行期参数

- **`<packaging>jar</packaging>` 模块落点**：单模块放 `src/test/java/<rootPackagePath>/guardrails/`；多模块聚合工程**必须**落于可加载全业务类路径的 **`<packaging>jar</packaging>` 装配/验证模块**（**严禁**放于 `<packaging>pom</packaging>` 父/聚合 POM，Surefire 会跳过 `pom` 模块测试）。在 `AGENTS.md` 注明 `mvn -pl <子模块>` 局部运行不会触发该验证模块。
- **特性块按需裁剪（`// guardrails:feature`）**：`ArchitectureGuardrailTest` 内使用 `// guardrails:feature feign|dubbo|grpc|http-exchange` ... `// guardrails:end` 包裹特定微服务规则（`dubbo` 同时包裹 `JavaField` import）。`guardrails.mjs` 按探测到的依赖自动裁剪未启用块，避免 `-Xlint:all` 报未使用导入或空规则噪音。
- **观察期与安全自愈参数**：
  - `-Dguardrails.mode=warn`（或 `.guardrails/manifest.json` `"mode": "warn"`）：违规打印 `[WARN]` 而不中断构建，适合存量项目观察期。
  - `-Dguardrails.fix=true`：`IndexGuardrailTest` 自动更新 `engineering-index.md` 中已注册的漂移计数；`MigrationGuardrailTest` 仅对**新增未归档** `.sql` 迁移（跳过 `R__*.sql` 与破坏性 DDL）追加 `rel/path=sha256` 到 `guardrails-migration-checksums.txt`，绝不篡改已归档哈希。
- **离线 / JUnit 4 降级**：私服无 ArchUnit 缓存时跳过 `ArchitectureGuardrailTest`；降级 JUnit 4 时替换 `org.junit.Test` / `Assert`、为 `@Test` 加 `public`，并将 `assertTrue(cond, msg)` 改为 `assertTrue(msg, cond)`。

## 3. ArchUnit Store、`allowStoreUpdate` 与 `.gitattributes`

- **只读棘轮配置（`src/test/resources/archunit.properties`）**：
  ```properties
  # [engineering-guardrails]
  freeze.store.default.path=src/test/resources/guardrails-archunit-store
  freeze.store.default.allowStoreCreation=false
  freeze.store.default.allowStoreUpdate=false
  ```
  提交态保持双 `false` 只读；首次建库临时设 `allowStoreCreation=true`，**向已有 Store 新增规则**需临时设 `allowStoreUpdate=true`（或传 `-Darchunit.freeze.refreeze=true`），生成后立即锁回双 `false`。多模块在验证模块 POM Surefire `<systemPropertyVariables>` 传入 `archunit.freeze.store.default.path=${project.basedir}/src/test/resources/guardrails-archunit-store`，勿对 `src/test/resources` 开 resource filtering。
- **`.gitattributes` LF 规则**：为防止 Windows/Linux 换行符差异导致 ArchUnit Store 哈希或只读比对误报，在仓库 `.gitattributes` 补充：
  ```gitattributes
  **/guardrails-archunit-store/** text eol=lf
  ```

## 4. 规则边界、静态门禁排除与 Docker 适配

- **静态边界**：启用 `.withOptionalLayers(true)`；`Api` 层默认排除 `..api..` 以免误伤远程客户端接口；`@Transactional(propagation = NOT_SUPPORTED / NEVER)` 自动豁免；3 跳 BFS 覆盖具体类与私有方法（动态代理/Lambda/`TransactionTemplate` 为静态字节码边界）。
- **静态检查与白名单**：严格 Checkstyle / SpotBugs / PMD 仓需排除 `guardrails/**`；Docker 仅 `COPY src` 时索引放 `src/test/resources/engineering-index.md`；有意保留的本地占位密码写入 `src/test/resources/guardrails-config-allowlist.txt`（格式 `rel/path|key`）。

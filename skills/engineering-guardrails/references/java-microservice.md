# Java 后端 / 微服务工程指南

适用于 Maven / Gradle 构建的 Java 后端与微服务仓库。**全部护栏由原生 JUnit 测试类直接承载**，不引入多 JVM 脚本桥接与外部解释器依赖。

## 1. 工程信号与环境兼容性探测

| 维度 | 探测目标 | 判定与落盘策略 |
|---|---|---|
| 构建与引擎 | `pom.xml`、`build.gradle*`、JDK 版本、`junit-jupiter` vs JUnit 4 | 识别聚合模块与测试引擎；确认 `test` 依赖解析与 Docker 上下文 |
| 真实包名 | `controller`/`web`/`interfaces`、`service`/`application`、`domain`、`mapper`/`repository`/`dao` | 提取 `{{ROOT_PACKAGE}}` 与后缀；不把 `infrastructure` 强划入 `Persistence` |
| 接口与实体 | `@RestController` / `@Controller+@ResponseBody` / `@FeignClient` / `@DubboService` / `@GrpcService`；`@Entity` / `@TableName` / `*DO` / `*PO` | 判定 API 与持久化实体隔离规则（均支持组合元注解） |
| 稳定性与迁移 | `@Transactional`（Spring / Jakarta / Javax）、`Feign`/`Dubbo`/`@*Exchange`/`RestTemplate`/`WebClient`/`RestClient`/`HttpClient`、`application*.yml`/`bootstrap*.yml`、`db/migration/*.sql` | 判定事务远程调用、配置密钥与迁移不可变性校验 |

## 2. 落点、构建挂载与离线 / JDK 8 / JUnit 4 降级

- **落点**：单模块放 `src/test/java/<rootPackagePath>/guardrails/`（替换 `{{ROOT_PACKAGE}}`）；多模块聚合工程**必须**落于可加载全业务类路径的 **`<packaging>jar</packaging>` 装配/验证模块**（**严禁**放于 `<packaging>pom</packaging>` 父/聚合 POM，Maven 会跳过 `pom` 模块的 Surefire 测试）。测试类会自动向上定位 `repoRoot` 并递归扫描各子模块 `*/src/main/resources` 与 `db/migration`。在 `AGENTS.md` 注明 `mvn -pl <子模块>` 局部运行不会触发该验证模块。
- **构建挂载与模板**：
  - **Lite 档（纯索引最小校验，零依赖，JDK 8+）**：拷贝 [`IndexGuardrailTest.java.tpl`](../assets/java-microservice/IndexGuardrailTest.java.tpl)，仅校验受检工程索引链接、`golden-path` 与实数统计哨兵。
  - **Full 档 · 索引/密钥/迁移护栏（零外部依赖，JDK 8+）**：拷贝 [`RepoGuardrailTest.java.tpl`](../assets/java-microservice/RepoGuardrailTest.java.tpl)，一步完成**多模块工程索引（含 `src/test/resources/engineering-index.md`）**、**收紧后的 YAML/Properties 密钥扫描**（覆盖 `secret-key`/`signing-key`/`encryption-key`/`master-key` 与流式 YAML `{ k: v }`，排除 `NON_SECRET_KEY_RE` 元信息后缀/前缀但仍强制扫 URL 内嵌凭据，不打印原文）与 **Flyway LF 归一化 SHA-256 清单及去注释 DDL 检查**（通过顶层 `MIGRATION_SUBDIRS` 常量适配自定义 `spring.flyway.locations`）。
  - **Full 档 · ArchUnit 字节码护栏（JDK 8+ & JUnit 5）**：先用离线安全命令试跑（`mvn -o test-compile` 或 `gradle testClasses --offline`；仅在私服缓存就绪或显式允许联网且支持 JUnit 5 时，于 `test` scope 最小引入 `com.tngtech.archunit:archunit-junit5:1.4.1` 并启用 [`ArchitectureGuardrailTest.java.tpl`](../assets/java-microservice/ArchitectureGuardrailTest.java.tpl)；Gradle 需声明 `useJUnitPlatform()`）。
  - **离线私服缺依赖 / JUnit 4 降级**：跳过 ArchUnit 依赖注入（不破坏现有构建），仅落地 `RepoGuardrailTest` 或 `IndexGuardrailTest`；降级 JUnit 4 时须同步改四项：`import org.junit.Test;`、`import static org.junit.Assert.assertTrue;` / `fail;`、所有 `@Test` 方法加 `public`、并将 **`assertTrue(cond, msg)` 反序改为 JUnit 4 的 `assertTrue(msg, cond)`**。
- **ArchUnit 只读棘轮**（`src/test/resources/archunit.properties`）：
  ```properties
  # [engineering-guardrails]
  freeze.store.default.path=src/test/resources/guardrails-archunit-store
  freeze.store.default.allowStoreCreation=false
  freeze.store.default.allowStoreUpdate=false
  ```
  提交态**双 `false`** 保证只读；首次建库临时设 `allowStoreCreation=true`，**向已有 Store 新增规则**需临时设 `allowStoreUpdate=true`（或传 `-Darchunit.freeze.refreeze=true`），跑完立即锁回双 `false`。**多模块注意**：切勿对 `src/test/resources` 开 Maven resource filtering（会破坏 Spring `${VAR}`）；在**验证模块 POM** 的 Surefire `<systemPropertyVariables>` 中传 `archunit.freeze.store.default.path=${project.basedir}/src/test/resources/guardrails-archunit-store`。
- **Flyway 清单与 Liquibase 提示**：存量 `db/migration/*.sql` 按 `rel/path=sha256` 存入永久文件 `src/test/resources/guardrails-migration-checksums.txt`（算哈希前须 `\r\n`→`\n` 归一化以保证 Windows/Linux CI 一致）。若 `spring.flyway.locations` 指向自定义目录，修改 `RepoGuardrailTest` 顶部 `MIGRATION_SUBDIRS` 常量；若项目使用 Liquibase（`db/changelog/`），按同等哈希防篡改与破坏性 DDL 规则扩展该测试即可。

## 3. 规则适配、静态检查排除与 Docker 避坑

- **包规则、豁免与调用链边界**：`ArchitectureGuardrailTest` 启用 `.withOptionalLayers(true)` 兼容三层服务，`Api` 层默认排除 `..api..` 以免误伤 `Service` 调用 Feign/Dubbo 客户端接口（仅当 `..api..` 为入站端点时手动加回）；`@Transactional(propagation = NOT_SUPPORTED / NEVER)` 方法**自动豁免**事务远程调用检查；同步识别 Spring Boot 3 方法级/接口级 `@*Exchange`（HTTP Interface）远程调用。采用**有界 3 跳具体调用链 BFS**（`MAX_REMOTE_CALL_DEPTH = 3`，覆盖同类私有辅助方法与具体 Helper/Gateway 类；**接口动态派发、Lambda 合成方法体与编程式 `TransactionTemplate` 回调属于静态字节码分析边界，不跨越未解析实现**）；采用小驼峰方法级 `@ArchTest`，勿开与分层冲突的顶层 `slices()`。
- **严苛企业仓静态检查排除**：若仓库开启严格 Checkstyle / SpotBugs / PMD 门禁，在对应过滤/排除配置中添加 `guardrails/**`（或对应测试包路径），避免模板样式误报阻断构建。
- **Docker 与白名单**：若 Dockerfile 仅 `COPY src`，索引可放 `src/test/resources/engineering-index.md`（测试类自动识别）；有意保留的本地占位密码写入 `src/test/resources/guardrails-config-allowlist.txt`（精确全路径 `rel/path|spring.datasource.password`）。

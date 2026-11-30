# Java 后端 / 微服务工程指南

适用于 Maven / Gradle 构建的 Java 后端与微服务仓库。**全部护栏由原生 JUnit 测试类直接承载**，不引入多 JVM 脚本桥接与外部解释器依赖。

## 1. 工程信号与环境兼容性探测

| 维度 | 探测目标 | 判定与落盘策略 |
|---|---|---|
| 构建与引擎 | `pom.xml`、`build.gradle*`、JDK 版本、`junit-jupiter` vs JUnit 4 | 识别聚合模块与测试引擎；确认 `test` 依赖解析与 Docker 上下文 |
| 真实包名 | `controller`/`web`/`interfaces`、`service`/`application`、`domain`、`mapper`/`repository`/`dao` | 提取 `{{ROOT_PACKAGE}}` 与后缀；不把 `infrastructure` 强划入 `Persistence` |
| 接口与实体 | `@RestController` / `@Controller+@ResponseBody` / `@FeignClient` / `@DubboService` / `@GrpcService`；`@Entity` / `@TableName` / `*DO` / `*PO` | 判定 API 与持久化实体隔离规则（均支持组合元注解） |
| 稳定性与迁移 | `@Transactional`（Spring / Jakarta / Javax）、`Feign`/`Dubbo`/`RestTemplate`/`WebClient`/`RestClient`/`HttpClient`、`application*.yml`/`bootstrap*.yml`、`db/migration/*.sql` | 判定事务远程调用、配置密钥与迁移不可变性校验 |

## 2. 落点、构建挂载与离线 / JDK 8 / JUnit 4 降级

- **落点**：单模块放 `src/test/java/<rootPackagePath>/guardrails/`（替换 `{{ROOT_PACKAGE}}`）；多模块聚合工程放在能加载全业务类路径的聚合模块（`RepoGuardrailTest` 会自动向上定位 `repoRoot` 并递归扫描各子模块 `*/src/main/resources` 与 `db/migration`）。在 `AGENTS.md` 注明 `mvn -pl <子模块>` 局部运行不会触发聚合测试。
- **构建挂载与模板**：
  - **JUnit 5 原生护栏（零外部依赖，JDK 8+ 均可编译）**：拷贝 [`RepoGuardrailTest.java.tpl`](../assets/java-microservice/RepoGuardrailTest.java.tpl)，一步完成**多模块工程索引（含 `src/test/resources/engineering-index.md`）**、**YAML 全路径/URL 内嵌凭据扫描（忽略布尔/数值/`ENC()`/`{cipher}` 且不打印值）**、**Flyway LF 归一化 SHA-256 清单与去注释 DDL 检查**。
  - **ArchUnit 字节码护栏（JDK 8+ & JUnit 5）**：先用离线安全命令试跑（`mvn -o test-compile` 或 `gradle testClasses --offline`；仅在私服缓存就绪或显式允许联网且支持 JUnit 5 时，于 `test` scope 最小引入 `com.tngtech.archunit:archunit-junit5:1.4.1` 并启用 [`ArchitectureGuardrailTest.java.tpl`](../assets/java-microservice/ArchitectureGuardrailTest.java.tpl)；Gradle 需声明 `useJUnitPlatform()`）。
  - **离线私服缺依赖 / JUnit 4 降级**：跳过 ArchUnit 依赖注入（不破坏现有构建），仅落地 `RepoGuardrailTest`；降级 JUnit 4 时须同步改四项：`import org.junit.Test;`、`import static org.junit.Assert.assertTrue;` / `fail;`、所有 `@Test` 方法加 `public`、并将 **`assertTrue(cond, msg)` 反序改为 JUnit 4 的 `assertTrue(msg, cond)`**。
- **ArchUnit 只读棘轮**（`src/test/resources/archunit.properties`）：
  ```properties
  # [engineering-guardrails]
  freeze.store.default.path=src/test/resources/guardrails-archunit-store
  freeze.store.default.allowStoreCreation=false
  freeze.store.default.allowStoreUpdate=false
  ```
  提交态**双 `false`** 保证只读；仅首次/新增规则时临时设 `allowStoreCreation=true` 跑完锁回 `false`。**多模块注意**：切勿对 `src/test/resources` 开 Maven resource filtering（会破坏 Spring `${VAR}`）；在聚合 POM Surefire `<systemPropertyVariables>` 传 `archunit.freeze.store.default.path=${project.basedir}/src/test/resources/guardrails-archunit-store`。
- **Flyway 清单初始化**：存量 `db/migration/*.sql` 按 `rel/path=sha256` 存入永久文件 `src/test/resources/guardrails-migration-checksums.txt`（算哈希前须 `\r\n`→`\n` 归一化以保证 Windows/Linux CI 一致）。

## 3. 规则适配、Checkstyle 与 Docker 避坑

- **包规则与 Checkstyle**：`ArchitectureGuardrailTest` 启用 `.withOptionalLayers(true)` 兼容三层服务，`Api` 层默认排除 `..api..` 以免误伤 `Service` 调用 Feign/Dubbo 客户端接口（仅当 `..api..` 为入站端点时手动加回）；采用小驼峰方法级 `@ArchTest`，勿开与分层冲突的顶层 `slices()`。
- **Docker 与白名单**：若 Dockerfile 仅 `COPY src`，索引可放 `src/test/resources/engineering-index.md`（`RepoGuardrailTest` 自动识别）；有意保留的本地占位密码写入 `src/test/resources/guardrails-config-allowlist.txt`（精确全路径 `rel/path|spring.datasource.password`）。

package {{ROOT_PACKAGE}}.guardrails;

import static com.tngtech.archunit.base.DescribedPredicate.not;
import static com.tngtech.archunit.core.domain.JavaClass.Predicates.assignableTo;
import static com.tngtech.archunit.core.domain.JavaClass.Predicates.resideInAnyPackage;
import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.methods;
import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;
import static com.tngtech.archunit.library.Architectures.layeredArchitecture;
import static com.tngtech.archunit.library.freeze.FreezingArchRule.freeze;

import com.tngtech.archunit.base.DescribedPredicate;
import com.tngtech.archunit.core.domain.JavaAccess;
import com.tngtech.archunit.core.domain.JavaAnnotation;
import com.tngtech.archunit.core.domain.JavaClass;
import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.domain.JavaEnumConstant;
// guardrails:feature dubbo
import com.tngtech.archunit.core.domain.JavaField;
// guardrails:end
import com.tngtech.archunit.core.domain.JavaMethod;
import com.tngtech.archunit.core.domain.JavaMethodCall;
import com.tngtech.archunit.core.domain.JavaModifier;
import com.tngtech.archunit.core.domain.properties.HasAnnotations;
import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchCondition;
import com.tngtech.archunit.lang.ArchRule;
import com.tngtech.archunit.lang.ConditionEvents;
import com.tngtech.archunit.lang.SimpleConditionEvent;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashSet;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.Executors;

/**
 * [engineering-guardrails] Checkstyle-safe ArchUnit 1.4.1 guardrails for Java microservices.
 * Uses method-style @ArchTest declarations (camelCase) and excludes ..infrastructure.. from Persistence
 * so cross-cutting security/scheduler classes do not trigger false positives.
 * Supports feature stripping (feign, dubbo, grpc, http-exchange) and warn/enforce modes.
 * Static-bytecode boundaries: invokedynamic (lambdas/method refs), TransactionTemplate, and interface dispatch.
 * Snapshots live in src/test/resources/guardrails-archunit-store.
 *
 * @guardrails-version 3.1.0
 * @guardrails-managed
 */
@AnalyzeClasses(packages = "{{ROOT_PACKAGE}}", importOptions = ImportOption.DoNotIncludeTests.class)
public class ArchitectureGuardrailTest {

    private static final int MAX_REMOTE_CALL_DEPTH = 3;
    private static final String SPRING_TX = "org.springframework.transaction.annotation.Transactional";
    private static final String JAKARTA_TX = "jakarta.transaction.Transactional";
    private static final String JAVAX_TX = "javax.transaction.Transactional";
    private static volatile Boolean warnModeCache;

    // 1. Forbid upward leaks and skip-layer persistence access (disjoint layers avoid DDD package collisions)
    @ArchTest
    void layerDependenciesMustBeRespected(JavaClasses classes) {
        DescribedPredicate<JavaClass> apiLayer =
                resideInAnyPackage("..controller..", "..web..", "..interfaces..");
        DescribedPredicate<JavaClass> persistenceLayer =
                resideInAnyPackage("..mapper..", "..repository..", "..dao..", "..persistence..")
                        .and(not(apiLayer));
        DescribedPredicate<JavaClass> serviceLayer =
                resideInAnyPackage("..service..", "..application..")
                        .and(not(apiLayer)).and(not(persistenceLayer));
        DescribedPredicate<JavaClass> domainLayer =
                resideInAnyPackage("..domain..")
                        .and(not(apiLayer)).and(not(persistenceLayer)).and(not(serviceLayer));
        DescribedPredicate<JavaClass> runtimeLayer =
                resideInAnyPackage("..config..", "..security..", "..job..", "..task..",
                        "..scheduler..", "..listener..", "..consumer..", "..bootstrap..", "..infrastructure..")
                        .and(not(apiLayer)).and(not(persistenceLayer))
                        .and(not(serviceLayer)).and(not(domainLayer));
        checkRule(freeze(
                layeredArchitecture().consideringAllDependencies()
                        .withOptionalLayers(true)
                        .layer("Api").definedBy(apiLayer)
                        .layer("Service").definedBy(serviceLayer)
                        .layer("Domain").definedBy(domainLayer)
                        .layer("Persistence").definedBy(persistenceLayer)
                        .layer("Runtime").definedBy(runtimeLayer)
                        .whereLayer("Api").mayNotBeAccessedByAnyLayer()
                        .whereLayer("Persistence").mayOnlyBeAccessedByLayers("Service", "Runtime")
                        .whereLayer("Domain").mayNotAccessAnyLayer()
                        .allowEmptyShould(true)
        ), classes);
    }

    // 2. Prevent persistence entities from leaking directly across external API boundaries
    @ArchTest
    void entityMustNotLeakToExternalInterfaces(JavaClasses classes) {
        checkRule(freeze(
                noClasses().that(areExternalApiTypes())
                        .should(exposePersistenceEntitiesInApiMethods())
                        .allowEmptyShould(true)
        ), classes);
    }

    // 3. Prohibit blocking remote HTTP/RPC calls inside active @Transactional boundaries (method or class level)
    @ArchTest
    void transactionalBoundariesMustNotCallRemoteClients(JavaClasses classes) {
        checkRule(freeze(
                methods()
                        .that(haveActiveTransaction())
                        .should(notCallRemoteClients())
                        .allowEmptyShould(true)
        ), classes);
    }

    // 4. Prohibit unmanaged executors, raw Thread construction, & standard streams inside business packages
    @ArchTest
    void noUnmanagedExecutorsOrStdStreams(JavaClasses classes) {
        checkRule(freeze(
                noClasses().that().resideInAPackage("{{ROOT_PACKAGE}}..")
                        .should().callMethodWhere(JavaAccess.Predicates.targetOwner(assignableTo(Executors.class)))
                        .orShould().callConstructorWhere(JavaAccess.Predicates.targetOwner(assignableTo(Thread.class)))
                        .orShould().accessField(System.class, "out")
                        .orShould().accessField(System.class, "err")
                        .orShould().callMethod(Throwable.class, "printStackTrace")
                        .allowEmptyShould(true)
        ), classes);
    }

    private static void checkRule(ArchRule rule, JavaClasses classes) {
        if (!isWarnMode()) {
            rule.check(classes);
            return;
        }
        try {
            rule.check(classes);
        } catch (AssertionError err) {
            System.out.println("[WARN] Architecture guardrail violation (warn mode): " + err.getMessage());
        } catch (RuntimeException err) {
            if (isFreezeStoreException(err)) {
                System.out.println("[WARN] Architecture guardrail store warning (warn mode): "
                        + err.getMessage());
                return;
            }
            throw err;
        }
    }

    private static boolean isFreezeStoreException(Throwable err) {
        Throwable cur = err;
        for (int depth = 0; cur != null && depth < 10; depth++) {
            String cls = cur.getClass().getName();
            String msg = cur.getMessage();
            if (cls.startsWith("com.tngtech.archunit.library.freeze.")) {
                return true;
            }
            if (msg != null && (msg.contains("allowStoreCreation")
                    || msg.contains("allowStoreUpdate") || msg.contains("ViolationStore"))) {
                return true;
            }
            cur = cur.getCause();
        }
        return false;
    }

    private static boolean isWarnMode() {
        String prop = System.getProperty("guardrails.mode");
        if (prop != null && !prop.trim().isEmpty()) {
            return "warn".equalsIgnoreCase(prop.trim());
        }
        Boolean cached = warnModeCache;
        if (cached == null) {
            cached = GuardrailSupport.isWarnMode(GuardrailSupport.findRepoRoot());
            warnModeCache = cached;
        }
        return cached.booleanValue();
    }

    private static DescribedPredicate<JavaClass> areExternalApiTypes() {
        return new DescribedPredicate<JavaClass>("be an external API endpoint or RPC service") {
            @Override
            public boolean test(JavaClass candidate) {
                return candidate.isMetaAnnotatedWith("org.springframework.web.bind.annotation.RestController")
                        // guardrails:feature feign
                        || candidate.isMetaAnnotatedWith("org.springframework.cloud.openfeign.FeignClient")
                        // guardrails:end
                        // guardrails:feature dubbo
                        || candidate.isMetaAnnotatedWith("org.apache.dubbo.config.annotation.DubboService")
                        || candidate.isMetaAnnotatedWith("com.alibaba.dubbo.config.annotation.Service")
                        // guardrails:end
                        // guardrails:feature grpc
                        || candidate.isMetaAnnotatedWith("net.devh.boot.grpc.server.service.GrpcService")
                        // guardrails:end
                        || candidate.isMetaAnnotatedWith("org.springframework.stereotype.Controller");
            }
        };
    }

    private static DescribedPredicate<JavaMethod> haveActiveTransaction() {
        return new DescribedPredicate<JavaMethod>("be within an active @Transactional boundary") {
            @Override
            public boolean test(JavaMethod method) {
                Boolean methodState = resolveTransactionalState(method);
                if (methodState != null) {
                    return methodState.booleanValue();
                }
                return Boolean.TRUE.equals(resolveTransactionalState(method.getOwner()));
            }
        };
    }

    private static Boolean resolveTransactionalState(HasAnnotations<?> item) {
        Boolean springState = readTxAnnotationState(item, SPRING_TX, "propagation");
        if (springState != null) {
            return springState;
        }
        Boolean jakartaState = readTxAnnotationState(item, JAKARTA_TX, "value");
        if (jakartaState != null) {
            return jakartaState;
        }
        Boolean javaxState = readTxAnnotationState(item, JAVAX_TX, "value");
        if (javaxState != null) {
            return javaxState;
        }
        if (item.isMetaAnnotatedWith(SPRING_TX) || item.isMetaAnnotatedWith(JAKARTA_TX)
                || item.isMetaAnnotatedWith(JAVAX_TX)) {
            return Boolean.TRUE;
        }
        return null;
    }

    private static Boolean readTxAnnotationState(HasAnnotations<?> item, String annType, String attrName) {
        Optional<? extends JavaAnnotation<?>> ann = item.tryGetAnnotationOfType(annType);
        if (!ann.isPresent()) {
            return null;
        }
        Optional<Object> prop = ann.get().get(attrName);
        if (prop.isPresent() && prop.get() instanceof JavaEnumConstant) {
            String mode = ((JavaEnumConstant) prop.get()).name();
            if ("NOT_SUPPORTED".equals(mode) || "NEVER".equals(mode)) {
                return Boolean.FALSE;
            }
        }
        return Boolean.TRUE;
    }

    /**
     * Performs a bounded {@value #MAX_REMOTE_CALL_DEPTH}-hop BFS concrete call-chain traversal from each
     * {@code @Transactional} method (catches same-class private helpers and concrete helper/gateway classes).
     * Static-bytecode boundaries: {@code invokedynamic} (lambdas/method references), programmatic
     * {@code TransactionTemplate}, and interface-dispatched calls are not traversed.
     */
    private static ArchCondition<JavaMethod> notCallRemoteClients() {
        return new ArchCondition<JavaMethod>("not call remote HTTP/RPC clients within bounded call chain") {
            @Override
            public void check(JavaMethod method, ConditionEvents events) {
                Deque<CallFrame> queue = new ArrayDeque<>();
                Set<String> visited = new HashSet<>();
                visited.add(method.getFullName());
                queue.add(new CallFrame(method, 1, method.getFullName()));
                while (!queue.isEmpty()) {
                    CallFrame frame = queue.removeFirst();
                    for (JavaMethodCall call : frame.method.getMethodCallsFromSelf()) {
                        if (isRemoteClientCall(call)) {
                            events.add(SimpleConditionEvent.violated(
                                    call, frame.chain + " -> " + call.getTarget().getFullName()));
                        } else if (frame.depth < MAX_REMOTE_CALL_DEPTH
                                && call.getTargetOwner().getName().startsWith("{{ROOT_PACKAGE}}.")) {
                            Optional<JavaMethod> next = call.getTarget().resolveMember();
                            if (next.isPresent() && visited.add(next.get().getFullName())) {
                                queue.addLast(new CallFrame(
                                        next.get(), frame.depth + 1,
                                        frame.chain + " -> " + next.get().getFullName()));
                            }
                        }
                    }
                }
            }
        };
    }

    private static final class CallFrame {
        private final JavaMethod method;
        private final int depth;
        private final String chain;

        private CallFrame(JavaMethod method, int depth, String chain) {
            this.method = method;
            this.depth = depth;
            this.chain = chain;
        }
    }

    private static boolean isRemoteClientCall(JavaMethodCall call) {
        JavaClass target = call.getTargetOwner();
        if (target.isAssignableTo("java.net.http.HttpClient")
                // guardrails:feature feign
                || target.isMetaAnnotatedWith("org.springframework.cloud.openfeign.FeignClient")
                // guardrails:end
                // guardrails:feature http-exchange
                || isHttpExchangeAnnotated(target)
                // guardrails:end
                // guardrails:feature grpc
                || target.getSimpleName().endsWith("BlockingStub")
                // guardrails:end
                || target.getName().equals("org.springframework.web.client.RestTemplate")
                || target.getName().equals("org.springframework.web.client.RestClient")
                || target.getName().startsWith("org.springframework.web.client.RestClient$")
                || target.getName().equals("org.springframework.web.reactive.function.client.WebClient")
                || target.getName().startsWith("org.springframework.web.reactive.function.client.WebClient$")) {
            return true;
        }
        // guardrails:feature http-exchange
        Optional<JavaMethod> resolvedTarget = call.getTarget().resolveMember();
        if (resolvedTarget.isPresent() && isHttpExchangeAnnotated(resolvedTarget.get())) {
            return true;
        }
        // guardrails:end
        // guardrails:feature dubbo
        for (JavaField field : call.getOriginOwner().getAllFields()) {
            boolean isDubboRef = field.isMetaAnnotatedWith("org.apache.dubbo.config.annotation.DubboReference")
                    || field.isMetaAnnotatedWith("com.alibaba.dubbo.config.annotation.Reference");
            if (isDubboRef && field.getRawType().equals(target)) {
                return true;
            }
        }
        // guardrails:end
        return false;
    }

    // guardrails:feature http-exchange
    private static boolean isHttpExchangeAnnotated(HasAnnotations<?> item) {
        return item.isMetaAnnotatedWith("org.springframework.web.service.annotation.HttpExchange")
                || item.isMetaAnnotatedWith("org.springframework.web.service.annotation.GetExchange")
                || item.isMetaAnnotatedWith("org.springframework.web.service.annotation.PostExchange")
                || item.isMetaAnnotatedWith("org.springframework.web.service.annotation.PutExchange")
                || item.isMetaAnnotatedWith("org.springframework.web.service.annotation.DeleteExchange")
                || item.isMetaAnnotatedWith("org.springframework.web.service.annotation.PatchExchange");
    }
    // guardrails:end

    private static ArchCondition<JavaClass> exposePersistenceEntitiesInApiMethods() {
        return new ArchCondition<JavaClass>("expose persistence entities in public API signatures") {
            @Override
            public void check(JavaClass apiClass, ConditionEvents events) {
                boolean classIsControllerOnly =
                        apiClass.isMetaAnnotatedWith("org.springframework.stereotype.Controller")
                        && !apiClass.isMetaAnnotatedWith("org.springframework.web.bind.annotation.RestController")
                        && !apiClass.isMetaAnnotatedWith("org.springframework.web.bind.annotation.ResponseBody");

                for (JavaMethod method : apiClass.getMethods()) {
                    if (!method.getModifiers().contains(JavaModifier.PUBLIC)) {
                        continue;
                    }
                    if (classIsControllerOnly
                            && !method.isMetaAnnotatedWith("org.springframework.web.bind.annotation.ResponseBody")) {
                        continue;
                    }
                    Set<JavaClass> referenced = new HashSet<>(method.getReturnType().getAllInvolvedRawTypes());
                    method.getParameterTypes().forEach(param -> referenced.addAll(param.getAllInvolvedRawTypes()));
                    for (JavaClass involved : referenced) {
                        if (isPersistenceEntity(involved)) {
                            events.add(SimpleConditionEvent.violated(
                                    method,
                                    method.getFullName() + " exposes persistence entity " + involved.getName()
                            ));
                        }
                    }
                }
            }

            private boolean isPersistenceEntity(JavaClass candidate) {
                if (candidate.isMetaAnnotatedWith("jakarta.persistence.Entity")
                        || candidate.isMetaAnnotatedWith("javax.persistence.Entity")
                        || candidate.isMetaAnnotatedWith("com.baomidou.mybatisplus.annotation.TableName")) {
                    return true;
                }
                String simple = candidate.getSimpleName();
                return (simple.endsWith("DO") || simple.endsWith("PO"))
                        && resideInAnyPackage(
                                "..entity..", "..po..", "..model..", "..domain..", "..persistence..")
                                .test(candidate);
            }
        };
    }
}

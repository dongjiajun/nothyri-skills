package {{ROOT_PACKAGE}}.guardrails;

import static org.junit.jupiter.api.Assertions.fail;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

/**
 * [engineering-guardrails] Standalone JUnit 5 Flyway migration guardrail (JDK 8+, zero extra dependencies).
 * Enforces per-directory unique versions (with leading-zero normalization), LF-normalized SHA-256
 * immutability, destructive DDL guard with SQL comment stripping, and -Dguardrails.fix=true checksum append.
 *
 * @guardrails-version 3.1.0
 * @guardrails-managed
 */
public class MigrationGuardrailTest {

    // Customize when spring.flyway.locations points outside db/migration (or set migrationSubdirs in manifest)
    private static final List<String> MIGRATION_SUBDIRS = Collections.unmodifiableList(
            Arrays.asList("db/migration"));
    private static final Pattern FLYWAY_VER_RE = Pattern.compile("^V([0-9]+(?:[._][0-9]+)*)__.+\\.sql$");
    private static final Pattern DESTRUCTIVE_DDL_RE =
            Pattern.compile("(?i)\\b(drop\\s+table|truncate\\s+(?:table\\s+)?)\\b");

    @Test
    void flywayMigrationsMustStayImmutable() throws IOException, NoSuchAlgorithmException {
        Path repoRoot = GuardrailSupport.findRepoRoot();
        Path realRoot = repoRoot.toRealPath();
        List<String> manifestSubdirs = GuardrailSupport.getMigrationSubdirs(repoRoot);
        List<String> subdirs = Collections.singletonList("db/migration").equals(MIGRATION_SUBDIRS)
                ? manifestSubdirs : MIGRATION_SUBDIRS;
        List<Path> migrationDirs = GuardrailSupport.discoverResourceDirs(repoRoot, subdirs);
        if (migrationDirs.isEmpty()) {
            return;
        }

        Map<String, String> manifest = loadChecksums(GuardrailSupport.resolveTestResourceLines(
                MigrationGuardrailTest.class, repoRoot, "guardrails-migration-checksums.txt"));
        boolean bootstrap = GuardrailSupport.isBootstrapMode();
        if (bootstrap && !manifest.isEmpty()) {
            fail("Refusing -Dguardrails.bootstrap=true when guardrails-migration-checksums.txt "
                    + "already has entries; use -Dguardrails.fix=true for new safe migrations");
            return;
        }
        Set<String> matchedManifestKeys = new HashSet<>();
        Map<String, String> newChecksums = new LinkedHashMap<>();
        Map<String, String> bootstrapChecksums = new LinkedHashMap<>();
        List<String> violations = new ArrayList<>();

        for (Path migrationDir : migrationDirs) {
            Map<Path, Set<String>> seenVersionsByDir = new HashMap<>();
            List<Path> files;
            try (Stream<Path> stream = Files.walk(migrationDir)) {
                files = stream.filter(p -> !Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS))
                        .filter(p -> p.getFileName() != null && p.getFileName().toString().endsWith(".sql"))
                        .sorted()
                        .collect(Collectors.toList());
            }
            for (Path sqlFile : files) {
                if (Files.isSymbolicLink(sqlFile) || !Files.isRegularFile(sqlFile)
                        || !GuardrailSupport.isWithinRoot(sqlFile.toRealPath(), realRoot)) {
                    fail("Symlinked or out-of-root migration file is not allowed: " + sqlFile);
                    return;
                }
                String name = sqlFile.getFileName().toString();
                boolean duplicateVersion = false;
                Matcher vm = FLYWAY_VER_RE.matcher(name);
                if (vm.matches()) {
                    Path parentDir = sqlFile.getParent() != null
                            ? sqlFile.getParent().toAbsolutePath().normalize() : migrationDir;
                    Set<String> seenVersions = seenVersionsByDir.computeIfAbsent(
                            parentDir, k -> new HashSet<>());
                    String ver = normalizeFlywayVersion(vm.group(1));
                    if (!seenVersions.add(ver)) {
                        duplicateVersion = true;
                        violations.add("Duplicate Flyway migration version: " + ver + " (" + name
                                + ") — renumber the new migration");
                    }
                }
                String relRepo = GuardrailSupport.normalize(
                        repoRoot.relativize(sqlFile.toAbsolutePath().normalize()).toString());
                String relMig = GuardrailSupport.normalize(migrationDir.relativize(sqlFile).toString());
                String manifestKey = manifest.containsKey(relRepo) ? relRepo
                        : (manifest.containsKey(relMig) ? relMig : null);
                if (name.startsWith("R__") && manifestKey == null) {
                    continue;
                }
                String sha = GuardrailSupport.sha256HexNormalized(sqlFile);
                if (manifestKey != null) {
                    matchedManifestKeys.add(manifestKey);
                    if (!manifest.get(manifestKey).equals(sha)) {
                        violations.add("Archived Flyway migration modified: " + manifestKey
                                + " (create a new migration instead of editing archived SQL)");
                    }
                } else {
                    if (!duplicateVersion) {
                        bootstrapChecksums.put(relRepo, sha);
                    }
                    if (!bootstrap) {
                        String rawSql = GuardrailSupport.readStringTolerant(sqlFile);
                        boolean destructive = !rawSql.contains("-- guardrail-allow: destructive-ddl")
                                && DESTRUCTIVE_DDL_RE.matcher(stripSqlComments(rawSql)).find();
                        if (destructive) {
                            if (manifest.isEmpty()) {
                                violations.add("Unapproved DROP TABLE / TRUNCATE in unarchived migration "
                                        + relRepo + " (if already deployed, NEVER edit historical SQL — "
                                        + "run once with -Dguardrails.bootstrap=true; if brand-new "
                                        + "unmerged SQL, add `-- guardrail-allow: destructive-ddl`)");
                            } else {
                                violations.add("Unapproved DROP TABLE / TRUNCATE in new migration "
                                        + relRepo + " (if brand-new unmerged SQL and intentional, add "
                                        + "`-- guardrail-allow: destructive-ddl`; never edit deployed SQL)");
                            }
                        } else if (!duplicateVersion) {
                            newChecksums.put(relRepo, sha);
                        }
                    }
                }
            }
        }
        for (String archived : manifest.keySet()) {
            if (!matchedManifestKeys.contains(archived)) {
                violations.add("Archived Flyway migration deleted: " + archived
                        + " (restore the archived migration file)");
            }
        }
        if (bootstrap && violations.isEmpty() && !bootstrapChecksums.isEmpty()) {
            int appended = appendChecksums(repoRoot, bootstrapChecksums);
            if (appended > 0) {
                System.out.println("[BOOTSTRAPPED] Recorded " + appended + " existing migration checksum(s)");
            }
            return;
        }
        if (!bootstrap && GuardrailSupport.isFixMode() && !newChecksums.isEmpty()) {
            int appended = appendChecksums(repoRoot, newChecksums);
            if (appended > 0) {
                System.out.println("[FIXED] Appended " + appended + " migration checksum(s)");
            }
        }
        GuardrailSupport.reportOrFail(repoRoot, "Flyway migration violations", violations);
    }

    private static int appendChecksums(Path repoRoot, Map<String, String> newChecksums) throws IOException {
        Path checksumsFile = GuardrailSupport.resolveTestResourcePath(
                repoRoot, "guardrails-migration-checksums.txt");
        if (checksumsFile.getParent() != null) {
            Files.createDirectories(checksumsFile.getParent());
        }
        StringBuilder sb = new StringBuilder();
        if (Files.exists(checksumsFile)) {
            byte[] existing = Files.readAllBytes(checksumsFile);
            if (existing.length > 0 && existing[existing.length - 1] != 0x0A) {
                sb.append('\n');
            }
        }
        for (Map.Entry<String, String> entry : newChecksums.entrySet()) {
            sb.append(entry.getKey()).append('=').append(entry.getValue()).append('\n');
        }
        Files.write(checksumsFile, sb.toString().getBytes(StandardCharsets.UTF_8),
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        return newChecksums.size();
    }

    private static Map<String, String> loadChecksums(List<String> lines) {
        if (lines == null || lines.isEmpty()) {
            return Collections.emptyMap();
        }
        Map<String, String> map = new HashMap<>();
        for (int i = 0; i < lines.size(); i++) {
            String line = lines.get(i).trim();
            if (line.isEmpty() || line.startsWith("#")) {
                continue;
            }
            int eq = line.indexOf('=');
            if (eq <= 0) {
                continue;
            }
            String key = GuardrailSupport.normalize(line.substring(0, eq).trim());
            String val = line.substring(eq + 1).trim();
            if (map.containsKey(key)) {
                fail("Duplicate Flyway checksum manifest entry at line " + (i + 1) + ": " + key);
            }
            map.put(key, val);
        }
        return map;
    }

    private static String normalizeFlywayVersion(String rawVer) {
        String[] parts = rawVer.replace('_', '.').split("\\.");
        for (int i = 0; i < parts.length; i++) {
            parts[i] = parts[i].replaceFirst("^0+(?!$)", "");
        }
        return String.join(".", parts);
    }

    private static String stripSqlComments(String sql) {
        StringBuilder out = new StringBuilder(sql.length());
        int n = sql.length();
        int i = 0;
        while (i < n) {
            char c = sql.charAt(i);
            if (c == '\'') {
                out.append(' ');
                i++;
                while (i < n) {
                    if (sql.charAt(i) == '\'') {
                        i++;
                        if (i < n && sql.charAt(i) == '\'') {
                            i++;
                        } else {
                            break;
                        }
                    } else {
                        i++;
                    }
                }
            } else if (c == '"') {
                out.append(' ');
                i++;
                while (i < n) {
                    if (sql.charAt(i) == '"') {
                        i++;
                        if (i < n && sql.charAt(i) == '"') {
                            i++;
                        } else {
                            break;
                        }
                    } else {
                        i++;
                    }
                }
            } else if (c == '-' && i + 1 < n && sql.charAt(i + 1) == '-') {
                out.append(' ');
                i += 2;
                while (i < n && sql.charAt(i) != '\n' && sql.charAt(i) != '\r') {
                    i++;
                }
            } else if (c == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
                out.append(' ');
                i += 2;
                while (i + 1 < n && !(sql.charAt(i) == '*' && sql.charAt(i + 1) == '/')) {
                    i++;
                }
                i = (i + 1 < n) ? i + 2 : n;
            } else {
                out.append(c);
                i++;
            }
        }
        return out.toString();
    }
}

package {{ROOT_PACKAGE}}.guardrails;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

/**
 * [engineering-guardrails] JUnit-native repository guardrails (JDK 8+ & JUnit 5, zero extra dependencies).
 * Verifies engineering-index.md links/golden-paths/counters, scans multi-module config files for plaintext
 * secrets without printing values, and enforces Flyway migration SHA-256 immutability (LF-normalized).
 */
public class RepoGuardrailTest {

    private static final int MAX_INDEX_LINES = 120;
    private static final boolean IS_WINDOWS =
            System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
    private static final Set<String> IGNORED_DIRS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            ".git", "node_modules", "target", "build", "dist", "out", ".gradle", ".venv", "venv", "__pycache__")));
    private static final Pattern GOLDEN_PATH_RE =
            Pattern.compile("<!--\\s*GUARDRAIL:\\s*golden-path=([^\\s>]+)\\s*-->");
    private static final Pattern COUNTER_RE =
            Pattern.compile("<!--\\s*GUARDRAIL:\\s*([a-zA-Z0-9_-]+)=(\\d+)\\s*-->");
    private static final Pattern LINK_TITLE_RE = Pattern.compile("^(.*?)\\s+(?:\"[^\"]*\"|'[^']*')\\s*$");
    // Customize when spring.flyway.locations points outside db/migration (relative to src/main/resources)
    private static final List<String> MIGRATION_SUBDIRS = Collections.unmodifiableList(
            Arrays.asList("db/migration"));
    private static final Pattern SENSITIVE_KEY_RE = Pattern.compile(
            "(?i)^[a-z0-9_.-]*(password|passwd|secret|token|api[-_]?key|access[-_]?key|"
            + "private[-_]?key|secret[-_]?key|signing[-_]?key|encrypt(?:ion)?[-_]?key|master[-_]?key)$");
    private static final Pattern NON_SECRET_KEY_RE = Pattern.compile(
            "(?i)(?:^(?:enable|disable|allow|require|use|has|is|max|min|expire|ttl|timeout|header|cookie|"
            + "param|query|field|column|claim|prefix|suffix|type|alg|algorithm|format|mode|strategy|"
            + "encoder|provider|issuer|subject|audience|name|path|file|location|url|uri|endpoint)[-_]"
            + "|[-_](?:header|cookie|param|query|prefix|suffix|ttl|timeout|expire|expiration|seconds|"
            + "millis|ms|minutes|hours|days|type|alg|algorithm|format|mode|strategy|encoder|provider|"
            + "name|path|file|location|uri|url|endpoint|enabled|disabled|required|length|size|count)$)");
    private static final Pattern URL_CRED_RE = Pattern.compile("://[^/\\s:@]*:([^/\\s@]+)@");
    private static final Pattern NUMBER_OR_DURATION_RE = Pattern.compile("^\\d+(?:\\.\\d+)?[smhdSMHD]?$");
    private static final Pattern FLYWAY_VER_RE = Pattern.compile("^V([0-9]+(?:[._][0-9]+)*)__.+\\.sql$");
    private static final Pattern DESTRUCTIVE_DDL_RE =
            Pattern.compile("(?i)\\b(drop\\s+table|truncate\\s+(?:table\\s+)?)\\b");

    @Test
    void engineeringIndexMustStayValid() throws IOException {
        Path repoRoot = findRepoRoot();
        Path indexFile = resolveIndexFile(repoRoot);
        if (indexFile == null) {
            fail("Expected engineering-index.md in docs/ai-context/, src/test/resources/, or scripts/guardrails/");
            return;
        }
        Path realRoot = repoRoot.toRealPath();
        if (!isWithinRoot(indexFile, repoRoot) || !isWithinRoot(indexFile.toRealPath(), realRoot)) {
            fail("Engineering index file escapes repository root: " + indexFile);
            return;
        }

        List<String> lines = Files.readAllLines(indexFile, StandardCharsets.UTF_8);
        List<String> violations = new ArrayList<>();
        if (lines.size() > MAX_INDEX_LINES) {
            violations.add("line-budget: engineering-index.md has " + lines.size()
                    + " lines (limit: " + MAX_INDEX_LINES + ")");
        }

        // Register project-specific counters when adding <!-- GUARDRAIL: key=N -->
        Map<String, Integer> counters = Collections.emptyMap();
        int checkedCount = 0;
        String fenceChar = null;
        int fenceLen = 0;
        for (int i = 0; i < lines.size(); i++) {
            int ln = i + 1;
            String rawLine = lines.get(i);
            String trimmed = rawLine.trim();
            if (fenceChar == null) {
                Matcher fm = Pattern.compile("^(`{3,}|~{3,})(.*)$").matcher(trimmed);
                if (fm.matches()) {
                    String marker = fm.group(1);
                    if (!(marker.charAt(0) == '`' && fm.group(2).contains(marker))) {
                        fenceChar = marker.substring(0, 1);
                        fenceLen = marker.length();
                    }
                    continue;
                }
            } else {
                if (trimmed.length() >= fenceLen && isFenceClosing(trimmed, fenceChar.charAt(0), fenceLen)) {
                    fenceChar = null;
                }
                continue;
            }

            String cleanedLine = rawLine.replaceAll("`[^`\\r\\n]+`", "");
            Matcher gp = GOLDEN_PATH_RE.matcher(cleanedLine);
            while (gp.find()) {
                checkedCount++;
                String rel = gp.group(1).trim();
                if (!isValidTarget(repoRoot, realRoot, repoRoot.resolve(rel), true)) {
                    violations.add("golden-path line " + ln + ": missing, blank, or outside repo: " + rel);
                }
            }
            for (String rawTarget : extractLinkTargets(cleanedLine)) {
                String target = cleanLinkTarget(rawTarget);
                if (target.isEmpty()) {
                    continue;
                }
                checkedCount++;
                if (!isValidTarget(repoRoot, realRoot, indexFile.getParent().resolve(target), false)) {
                    violations.add("broken-link line " + ln + ": " + rawTarget.trim());
                }
            }
            Matcher cm = COUNTER_RE.matcher(cleanedLine);
            while (cm.find()) {
                checkedCount++;
                String key = cm.group(1);
                if (!counters.containsKey(key)) {
                    violations.add("unknown-counter line " + ln + ": unregistered key '" + key + "'");
                } else if (Integer.parseInt(cm.group(2)) != counters.get(key)) {
                    violations.add("counter-drift line " + ln + ": '" + key + "' expected " + counters.get(key));
                }
            }
        }
        if (fenceChar != null) {
            violations.add("unclosed-fence: unclosed code fence in engineering-index.md");
        }
        if (checkedCount == 0 && violations.isEmpty()) {
            violations.add("empty-checks: engineering-index.md has 0 verifiable links, golden-paths, or counters");
        }
        assertTrue(violations.isEmpty(),
                "engineering-index.md violations:\n - " + String.join("\n - ", violations));
    }

    @Test
    void configFilesMustNotContainPlaintextSecrets() throws IOException {
        Path repoRoot = findRepoRoot();
        List<Path> resourceDirs = discoverResourceDirs(repoRoot, false);
        if (resourceDirs.isEmpty()) {
            return;
        }
        Set<String> allowlist = loadAllowlist(resolveTestResource(repoRoot, "guardrails-config-allowlist.txt"));
        List<String> findings = new ArrayList<>();
        for (Path resourcesDir : resourceDirs) {
            List<Path> configs;
            try (Stream<Path> walk = Files.walk(resourcesDir)) {
                configs = walk.filter(Files::isRegularFile)
                        .filter(p -> isConfigFileName(p.getFileName().toString()))
                        .sorted()
                        .collect(Collectors.toList());
            }
            for (Path cfg : configs) {
                scanConfigFile(repoRoot, cfg, allowlist, findings);
            }
        }
        assertTrue(findings.isEmpty(),
                "Plaintext secret or hardcoded fallback found (use ${ENV_VAR}): " + findings);
    }

    @Test
    void flywayMigrationsMustStayImmutable() throws Exception {
        Path repoRoot = findRepoRoot();
        List<Path> migrationDirs = discoverResourceDirs(repoRoot, true);
        if (migrationDirs.isEmpty()) {
            return;
        }
        Map<String, String> manifest = loadChecksums(
                resolveTestResource(repoRoot, "guardrails-migration-checksums.txt"));
        Set<String> matchedManifestKeys = new HashSet<>();
        for (Path migrationDir : migrationDirs) {
            Set<String> seenVersions = new HashSet<>();
            List<Path> files;
            try (Stream<Path> stream = Files.walk(migrationDir)) {
                files = stream.filter(Files::isRegularFile).sorted().collect(Collectors.toList());
            }
            for (Path sqlFile : files) {
                String name = sqlFile.getFileName().toString();
                if (!name.endsWith(".sql")) {
                    continue;
                }
                Matcher vm = FLYWAY_VER_RE.matcher(name);
                if (vm.matches()) {
                    String ver = vm.group(1).replace('_', '.');
                    assertTrue(seenVersions.add(ver), "Duplicate Flyway migration version: " + ver + " (" + name + ")");
                }
                String relRepo = normalize(repoRoot.relativize(sqlFile.toAbsolutePath().normalize()).toString());
                String relMig = normalize(migrationDir.relativize(sqlFile).toString());
                String manifestKey = manifest.containsKey(relRepo) ? relRepo
                        : (manifest.containsKey(relMig) ? relMig : null);
                String sha = sha256HexNormalized(sqlFile);
                if (manifestKey != null) {
                    matchedManifestKeys.add(manifestKey);
                    assertTrue(manifest.get(manifestKey).equals(sha),
                            "Archived Flyway migration modified: " + manifestKey + " (create a new migration)");
                } else {
                    String rawSql = new String(Files.readAllBytes(sqlFile), StandardCharsets.UTF_8);
                    if (!rawSql.contains("-- guardrail-allow: destructive-ddl")
                            && DESTRUCTIVE_DDL_RE.matcher(stripSqlComments(rawSql)).find()) {
                        fail("Unapproved DROP TABLE / TRUNCATE in new migration " + relRepo
                                + " (add `-- guardrail-allow: destructive-ddl` if intentional)");
                    }
                }
            }
        }
        for (String archived : manifest.keySet()) {
            assertTrue(matchedManifestKeys.contains(archived),
                    "Archived Flyway migration deleted: " + archived);
        }
    }

    private static void scanConfigFile(Path repoRoot, Path cfg, Set<String> allowlist, List<String> findings)
            throws IOException {
        String rel = normalize(repoRoot.relativize(cfg.toAbsolutePath().normalize()).toString());
        List<String> lines = Files.readAllLines(cfg, StandardCharsets.UTF_8);
        boolean isProperties = cfg.getFileName().toString().endsWith(".properties");
        List<int[]> indentStack = new ArrayList<>();
        List<String> keyStack = new ArrayList<>();

        for (int i = 0; i < lines.size(); i++) {
            int ln = i + 1;
            String raw = lines.get(i);
            String trimmed = raw.trim();
            if (trimmed.isEmpty() || trimmed.startsWith("#") || trimmed.startsWith("---")) {
                continue;
            }
            if (isProperties) {
                int sep = findPropertiesSep(trimmed);
                if (sep <= 0) {
                    scanUrlCreds(rel, ln, trimmed, trimmed, allowlist, findings);
                    continue;
                }
                String fullKey = stripQuotes(trimmed.substring(0, sep).trim());
                String val = stripQuotes(trimmed.substring(sep + 1).trim());
                checkConfigEntry(rel, ln, fullKey, "", val, allowlist, findings);
                continue;
            }

            int indent = countLeadingSpaces(raw);
            String work = raw.substring(indent);
            if (work.startsWith("- ") || "-".equals(work)) {
                indent += work.length() > 1 ? 2 : 1;
                work = work.length() > 1 ? work.substring(2).trim() : "";
                while (indent < raw.length() && raw.charAt(indent) == ' ') {
                    indent++;
                }
            }
            while (!indentStack.isEmpty() && indentStack.get(indentStack.size() - 1)[0] >= indent) {
                indentStack.remove(indentStack.size() - 1);
                keyStack.remove(keyStack.size() - 1);
            }
            int sep = findYamlSep(work);
            if (sep <= 0) {
                String parentKey = keyStack.isEmpty() ? "<item>" : String.join(".", keyStack);
                scanUrlCreds(rel, ln, parentKey, stripYamlComment(work), allowlist, findings);
                continue;
            }
            String key = stripQuotes(work.substring(0, sep).trim());
            String parentKey = keyStack.isEmpty() ? "" : keyStack.get(keyStack.size() - 1);
            String fullKey = keyStack.isEmpty() ? key : String.join(".", keyStack) + "." + key;
            String rawVal = stripYamlComment(work.substring(sep + 1)).trim();
            if (rawVal.isEmpty()) {
                indentStack.add(new int[] {indent});
                keyStack.add(key);
                continue;
            }
            if (rawVal.startsWith("{") && rawVal.endsWith("}")) {
                scanYamlFlowMapping(rel, ln, fullKey, rawVal, allowlist, findings);
                continue;
            }
            checkConfigEntry(rel, ln, fullKey, parentKey, stripQuotes(rawVal), allowlist, findings);
        }
    }

    private static void scanYamlFlowMapping(String rel, int ln, String fullKey, String flowVal,
            Set<String> allowlist, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        String parentLeaf = fullKey.contains(".") ? fullKey.substring(fullKey.lastIndexOf('.') + 1) : fullKey;
        String inner = flowVal.substring(1, flowVal.length() - 1).trim();
        for (String entry : splitFlowEntries(inner)) {
            int subSep = findYamlSep(entry);
            if (subSep <= 0) {
                scanUrlCreds(rel, ln, fullKey, entry, allowlist, findings);
                continue;
            }
            String subKey = stripQuotes(entry.substring(0, subSep).trim());
            String subRawVal = entry.substring(subSep + 1).trim();
            String subFullKey = fullKey + "." + subKey;
            if (subRawVal.startsWith("{") && subRawVal.endsWith("}")) {
                scanYamlFlowMapping(rel, ln, subFullKey, subRawVal, allowlist, findings);
            } else {
                checkConfigEntry(rel, ln, subFullKey, parentLeaf, stripQuotes(subRawVal), allowlist, findings);
            }
        }
    }

    private static List<String> splitFlowEntries(String inner) {
        List<String> entries = new ArrayList<>();
        if (inner.isEmpty()) {
            return entries;
        }
        char quote = 0;
        int braceDepth = 0;
        int bracketDepth = 0;
        int start = 0;
        for (int i = 0; i < inner.length(); i++) {
            char c = inner.charAt(i);
            if (c == '\\' && quote == '"') {
                i++;
                continue;
            }
            if (quote != 0) {
                if (c == quote) {
                    quote = 0;
                }
                continue;
            }
            if (c == '"' || c == '\'') {
                quote = c;
            } else if (c == '{') {
                braceDepth++;
            } else if (c == '}') {
                if (braceDepth > 0) {
                    braceDepth--;
                }
            } else if (c == '[') {
                bracketDepth++;
            } else if (c == ']') {
                if (bracketDepth > 0) {
                    bracketDepth--;
                }
            } else if (c == ',' && braceDepth == 0 && bracketDepth == 0) {
                String part = inner.substring(start, i).trim();
                if (!part.isEmpty()) {
                    entries.add(part);
                }
                start = i + 1;
            }
        }
        String tail = inner.substring(start).trim();
        if (!tail.isEmpty()) {
            entries.add(tail);
        }
        return entries;
    }

    private static void checkConfigEntry(String rel, int ln, String fullKey, String parentKey,
            String val, Set<String> allowlist, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        String leaf = fullKey.contains(".") ? fullKey.substring(fullKey.lastIndexOf('.') + 1) : fullKey;
        boolean leafSensitive = !NON_SECRET_KEY_RE.matcher(leaf).find()
                && SENSITIVE_KEY_RE.matcher(leaf).matches();
        boolean wrappedSensitive = ("value".equalsIgnoreCase(leaf)
                || "raw".equalsIgnoreCase(leaf)
                || "text".equalsIgnoreCase(leaf))
                && !parentKey.isEmpty()
                && !NON_SECRET_KEY_RE.matcher(parentKey).find()
                && SENSITIVE_KEY_RE.matcher(parentKey).matches();
        if ((leafSensitive || wrappedSensitive) && isPlaintextSecretValue(val)) {
            findings.add(rel + ":" + ln + " key=" + fullKey);
            return;
        }
        scanUrlCreds(rel, ln, fullKey, val, allowlist, findings);
    }

    private static void scanUrlCreds(String rel, int ln, String fullKey, String val,
            Set<String> allowlist, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        Matcher m = URL_CRED_RE.matcher(val);
        while (m.find()) {
            if (isPlaintextSecretValue(m.group(1))) {
                findings.add(rel + ":" + ln + " key=" + fullKey + " (url-credentials)");
                return;
            }
        }
    }

    private static boolean isPlaintextSecretValue(String val) {
        String s = val.trim();
        if (s.isEmpty() || "null".equalsIgnoreCase(s) || "~".equals(s)
                || "true".equalsIgnoreCase(s) || "false".equalsIgnoreCase(s)
                || NUMBER_OR_DURATION_RE.matcher(s).matches()
                || (s.startsWith("<") && s.endsWith(">"))
                || (s.startsWith("ENC(") && s.endsWith(")"))
                || s.startsWith("{cipher}")) {
            return false;
        }
        if (!s.contains("${")) {
            return true;
        }
        StringBuilder literal = new StringBuilder();
        int idx = 0;
        while (idx < s.length()) {
            int start = s.indexOf("${", idx);
            if (start == -1) {
                literal.append(s.substring(idx));
                break;
            }
            literal.append(s, idx, start);
            int depth = 1;
            int pos = start + 2;
            int colonIdx = -1;
            while (pos < s.length() && depth > 0) {
                char c = s.charAt(pos);
                if (c == '$' && pos + 1 < s.length() && s.charAt(pos + 1) == '{') {
                    depth++;
                    pos += 2;
                    continue;
                }
                if (c == '}' && --depth == 0) {
                    break;
                }
                if (c == ':' && depth == 1 && colonIdx == -1) {
                    colonIdx = pos;
                }
                pos++;
            }
            if (depth != 0) {
                return true;
            }
            if (colonIdx != -1) {
                String fallback = stripQuotes(s.substring(colonIdx + 1, pos).trim());
                if (isPlaintextSecretValue(fallback)) {
                    return true;
                }
            }
            idx = pos + 1;
        }
        String cleaned = literal.toString().replaceAll("(?i)\\b(?:Bearer|Basic|Token)\\b", "")
                .replaceAll("[\\s:_./,-]+", "");
        return !cleaned.isEmpty();
    }

    private static List<Path> discoverResourceDirs(Path repoRoot, boolean migrationsOnly) throws IOException {
        Path resourcesSuffix = Paths.get("src", "main", "resources");
        List<Path> migrationSuffixes = new ArrayList<>();
        if (migrationsOnly) {
            for (String sub : MIGRATION_SUBDIRS) {
                String cleaned = normalize(sub == null ? "" : sub.trim()).replaceAll("^/+|/+$", "");
                if (!cleaned.isEmpty()) {
                    migrationSuffixes.add(resourcesSuffix.resolve(cleaned).normalize());
                }
            }
        }
        List<Path> found = new ArrayList<>();
        Files.walkFileTree(repoRoot, new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                if (Files.isSymbolicLink(dir)) {
                    return FileVisitResult.SKIP_SUBTREE;
                }
                if (!dir.equals(repoRoot) && IGNORED_DIRS.contains(dir.getFileName().toString())) {
                    return FileVisitResult.SKIP_SUBTREE;
                }
                Path norm = dir.toAbsolutePath().normalize();
                if (!migrationsOnly && norm.endsWith(resourcesSuffix)) {
                    found.add(norm);
                    return FileVisitResult.SKIP_SUBTREE;
                }
                if (migrationsOnly) {
                    for (Path suffix : migrationSuffixes) {
                        if (norm.endsWith(suffix)) {
                            found.add(norm);
                            return FileVisitResult.SKIP_SUBTREE;
                        }
                    }
                }
                return FileVisitResult.CONTINUE;
            }
        });
        Collections.sort(found);
        return found;
    }

    private static boolean isValidTarget(Path repoRoot, Path realRoot, Path candidate, boolean requireNonBlankFile) {
        try {
            Path norm = candidate.toAbsolutePath().normalize();
            if (!isWithinRoot(norm, repoRoot) || !Files.exists(norm)) {
                return false;
            }
            Path real = norm.toRealPath();
            if (!isWithinRoot(real, realRoot)) {
                return false;
            }
            if (!requireNonBlankFile) {
                return true;
            }
            return Files.isRegularFile(real)
                    && !new String(Files.readAllBytes(real), StandardCharsets.ISO_8859_1).trim().isEmpty();
        } catch (InvalidPathException | IOException ex) {
            return false;
        }
    }

    private static boolean isWithinRoot(Path candidate, Path root) {
        String c = normalize(candidate.toAbsolutePath().normalize().toString());
        String r = normalize(root.toAbsolutePath().normalize().toString());
        if (IS_WINDOWS) {
            c = c.toLowerCase(Locale.ROOT);
            r = r.toLowerCase(Locale.ROOT);
        }
        return c.equals(r) || c.startsWith(r.endsWith("/") ? r : r + "/");
    }

    private static List<String> extractLinkTargets(String line) {
        List<String> targets = new ArrayList<>();
        for (int pos = 0; pos < line.length(); ) {
            int j = line.indexOf("](", pos);
            while (j != -1 && isEscaped(line, j)) {
                j = line.indexOf("](", j + 2);
            }
            if (j == -1) {
                break;
            }
            int openIdx = findOpeningBracket(line, j);
            if (openIdx == -1 || (openIdx > 0 && isAsciiIdentChar(line.charAt(openIdx - 1)))) {
                pos = j + 2;
                continue;
            }
            int depth = 1;
            int k = j + 2;
            char quote = 0;
            boolean inAng = false;
            for (; k < line.length() && depth > 0; k++) {
                char c = line.charAt(k);
                if (c == '\\') {
                    k++;
                    continue;
                }
                if (quote != 0) {
                    if (c == quote) {
                        quote = 0;
                    }
                } else if (inAng) {
                    if (c == '>') {
                        inAng = false;
                    }
                } else if (c == '"' || c == '\'') {
                    quote = c;
                } else if (c == '<') {
                    inAng = true;
                } else if (c == '(') {
                    depth++;
                } else if (c == ')') {
                    depth--;
                }
            }
            if (depth == 0) {
                targets.add(line.substring(j + 2, k - 1));
                pos = k;
            } else {
                pos = j + 2;
            }
        }
        return targets;
    }

    private static int findOpeningBracket(String line, int closeIdx) {
        int depth = 1;
        for (int i = closeIdx - 1; i >= 0; i--) {
            if (isEscaped(line, i)) {
                continue;
            }
            char c = line.charAt(i);
            if (c == ']') {
                depth++;
            } else if (c == '[') {
                depth--;
                if (depth == 0) {
                    return i;
                }
            }
        }
        return -1;
    }

    private static boolean isEscaped(String s, int idx) {
        int bs = 0;
        for (int i = idx - 1; i >= 0 && s.charAt(i) == '\\'; i--) {
            bs++;
        }
        return (bs % 2) == 1;
    }

    private static boolean isAsciiIdentChar(char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
    }

    private static String cleanLinkTarget(String raw) {
        String s = raw.trim();
        if (s.startsWith("<") && s.indexOf('>') > 1) {
            s = s.substring(1, s.indexOf('>')).trim();
        } else {
            Matcher m = LINK_TITLE_RE.matcher(s);
            if (m.matches()) {
                s = m.group(1).trim();
            }
        }
        if (s.isEmpty() || s.matches("(?i)^(https?://|mailto:|#).*")) {
            return "";
        }
        int cut = Math.min(s.contains("#") ? s.indexOf('#') : s.length(),
                s.contains("?") ? s.indexOf('?') : s.length());
        s = s.substring(0, cut).trim();
        try {
            String decoded = new URI(s.replace(" ", "%20")).getPath();
            return decoded != null ? decoded : s;
        } catch (Exception ex) {
            return s;
        }
    }

    private static boolean isFenceClosing(String trimmed, char fc, int minLen) {
        int count = 0;
        while (count < trimmed.length() && trimmed.charAt(count) == fc) {
            count++;
        }
        return count >= minLen && trimmed.substring(count).trim().isEmpty();
    }

    private static Path findRepoRoot() {
        Path cur = Paths.get("").toAbsolutePath().normalize();
        Path fallback = cur;
        while (cur != null) {
            if (Files.exists(cur.resolve(".git"))) {
                return cur;
            }
            if (hasBuildMarker(cur)) {
                fallback = cur;
            }
            cur = cur.getParent();
        }
        return fallback;
    }

    private static boolean hasBuildMarker(Path dir) {
        return Files.exists(dir.resolve("pom.xml"))
                || Files.exists(dir.resolve("build.gradle"))
                || Files.exists(dir.resolve("build.gradle.kts"))
                || Files.exists(dir.resolve("settings.gradle"))
                || Files.exists(dir.resolve("settings.gradle.kts"));
    }

    private static Path resolveIndexFile(Path root) {
        Path cwd = Paths.get("").toAbsolutePath().normalize();
        List<Path> candidates = Arrays.asList(
                root.resolve("docs").resolve("ai-context").resolve("engineering-index.md"),
                cwd.resolve("src").resolve("test").resolve("resources").resolve("engineering-index.md"),
                root.resolve("src").resolve("test").resolve("resources").resolve("engineering-index.md"),
                cwd.resolve("scripts").resolve("guardrails").resolve("engineering-index.md"),
                root.resolve("scripts").resolve("guardrails").resolve("engineering-index.md"));
        for (Path p : candidates) {
            if (Files.exists(p) && Files.isRegularFile(p)) {
                return p;
            }
        }
        return null;
    }

    private static Path resolveTestResource(Path repoRoot, String name) {
        Path cwdFile = Paths.get("src", "test", "resources", name).toAbsolutePath().normalize();
        return Files.isRegularFile(cwdFile)
                ? cwdFile
                : repoRoot.resolve("src").resolve("test").resolve("resources").resolve(name);
    }

    private static int findPropertiesSep(String trimmed) {
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if ((c == '=' || c == ':') && !isEscaped(trimmed, i)) {
                return i;
            }
        }
        return -1;
    }

    private static int findYamlSep(String s) {
        char quote = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\\') {
                i++;
                continue;
            }
            if (quote != 0) {
                if (c == quote) {
                    quote = 0;
                }
            } else if (c == '"' || c == '\'') {
                quote = c;
            } else if (c == ':' && (i + 1 == s.length() || Character.isWhitespace(s.charAt(i + 1))
                    || (i > 0 && (s.charAt(i - 1) == '"' || s.charAt(i - 1) == '\'')))) {
                return i;
            }
        }
        return -1;
    }

    private static String stripYamlComment(String s) {
        char quote = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\\' && quote == '"') {
                i++;
                continue;
            }
            if (quote != 0) {
                if (c == quote) {
                    quote = 0;
                }
            } else if (c == '"' || c == '\'') {
                quote = c;
            } else if (c == '#' && (i == 0 || Character.isWhitespace(s.charAt(i - 1)))) {
                return s.substring(0, i);
            }
        }
        return s;
    }

    private static int countLeadingSpaces(String s) {
        int i = 0;
        while (i < s.length() && s.charAt(i) == ' ') {
            i++;
        }
        return i;
    }

    private static String stripSqlComments(String sql) {
        String noBlock = sql.replaceAll("(?s)/\\*.*?\\*/", " ");
        return noBlock.replaceAll("(?m)--.*$", " ");
    }

    private static boolean isConfigFileName(String name) {
        return (name.startsWith("application") || name.startsWith("bootstrap"))
                && (name.endsWith(".yml") || name.endsWith(".yaml") || name.endsWith(".properties"));
    }

    private static String stripQuotes(String s) {
        if (s.length() >= 2 && ((s.startsWith("\"") && s.endsWith("\""))
                || (s.startsWith("'") && s.endsWith("'")))) {
            return s.substring(1, s.length() - 1);
        }
        return s;
    }

    private static Set<String> loadAllowlist(Path path) throws IOException {
        if (!Files.isRegularFile(path)) {
            return Collections.emptySet();
        }
        return Files.readAllLines(path, StandardCharsets.UTF_8).stream()
                .map(String::trim)
                .filter(l -> !l.isEmpty() && !l.startsWith("#"))
                .collect(Collectors.toSet());
    }

    private static Map<String, String> loadChecksums(Path path) throws IOException {
        if (!Files.isRegularFile(path)) {
            return Collections.emptyMap();
        }
        Map<String, String> map = new HashMap<>();
        List<String> lines = Files.readAllLines(path, StandardCharsets.UTF_8);
        for (int i = 0; i < lines.size(); i++) {
            String line = lines.get(i).trim();
            if (line.isEmpty() || line.startsWith("#")) {
                continue;
            }
            int eq = line.indexOf('=');
            if (eq <= 0) {
                continue;
            }
            String key = line.substring(0, eq).trim();
            String val = line.substring(eq + 1).trim();
            if (map.containsKey(key)) {
                fail("Duplicate Flyway checksum manifest entry at line " + (i + 1) + ": " + key);
            }
            map.put(key, val);
        }
        return map;
    }

    private static String sha256HexNormalized(Path file) throws Exception {
        byte[] raw = Files.readAllBytes(file);
        String text = new String(raw, StandardCharsets.UTF_8).replace("\r\n", "\n").replace("\r", "\n");
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(text.getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        for (byte b : digest) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }

    private static String normalize(String p) {
        return p.replace('\\', '/');
    }
}

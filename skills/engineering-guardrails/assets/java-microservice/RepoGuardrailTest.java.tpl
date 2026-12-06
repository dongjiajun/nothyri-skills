package {{ROOT_PACKAGE}}.guardrails;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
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
 *
 * @guardrails-version 2.0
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
            "(?:^(?i:enable|disable|allow|require|use|has|is|max|min|expire|ttl|timeout|header|"
            + "param|query|field|claim|prefix|suffix|type|alg|algorithm|format|mode|strategy|"
            + "encoder|issuer|subject|audience|name|path|file|location|url|uri|endpoint)"
            + "(?:[-_]|(?=[A-Z]))"
            + "|(?:[-_]|(?<=[a-z0-9])(?=[A-Z]))"
            + "(?i:header|cookie|param|query|prefix|suffix|ttl|timeout|expire|expiration|seconds|"
            + "millis|ms|minutes|hours|days|type|alg|algorithm|format|mode|strategy|encoder|"
            + "provider|name|path|file|location|uri|url|endpoint|enabled|disabled|required|"
            + "length|size|count)$)");
    private static final Pattern URL_CRED_RE = Pattern.compile("://[^/\\s:@]*:([^/\\s@]+)@");
    private static final Pattern JDBC_QUERY_CRED_RE =
            Pattern.compile("(?i)[?&](?:password|passwd|pwd)=([^&\\s\"']+)");
    private static final Pattern MAVEN_PLACEHOLDER_RE = Pattern.compile("^@[A-Za-z0-9_.-]+@$");
    private static final Pattern YAML_BLOCK_SCALAR_RE =
            Pattern.compile("^[|>](?:[+-]?[1-9]?|[1-9]?[+-]?)$");
    private static final Pattern FENCE_OPEN_RE = Pattern.compile("^(`{3,}|~{3,})(.*)$");
    private static final Pattern FLYWAY_VER_RE = Pattern.compile("^V([0-9]+(?:[._][0-9]+)*)__.+\\.sql$");
    private static final Pattern DESTRUCTIVE_DDL_RE =
            Pattern.compile("(?i)\\b(drop\\s+table|truncate\\s+(?:table\\s+)?)\\b");

    @Test
    void engineeringIndexMustStayValid() throws IOException {
        Path repoRoot = findRepoRoot();
        Path realRoot = repoRoot.toRealPath();
        Path indexFile = resolveIndexFile(repoRoot);
        List<String> lines;
        Path baseDir;
        if (indexFile != null) {
            if (Files.isSymbolicLink(indexFile) || !isWithinRoot(indexFile, repoRoot)
                    || !isWithinRoot(indexFile.toRealPath(), realRoot)) {
                fail("Engineering index file escapes repository root: " + indexFile);
                return;
            }
            try (InputStream in = Files.newInputStream(indexFile)) {
                lines = readLinesTolerant(in);
            }
            baseDir = indexFile.getParent() != null ? indexFile.getParent() : repoRoot;
        } else {
            try (InputStream in = RepoGuardrailTest.class.getClassLoader()
                    .getResourceAsStream("engineering-index.md")) {
                if (in == null) {
                    fail("Expected engineering-index.md in docs/ai-context/, src/test/resources/, "
                            + "scripts/guardrails/, or classpath");
                    return;
                }
                lines = readLinesTolerant(in);
            }
            baseDir = resolveClasspathBaseDir(repoRoot, realRoot);
        }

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
                Matcher fm = FENCE_OPEN_RE.matcher(trimmed);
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
                if (!isValidTarget(repoRoot, realRoot, baseDir.resolve(target), false)) {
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
        Path realRoot = repoRoot.toRealPath();
        List<Path> resourceDirs = discoverResourceDirs(repoRoot, realRoot, false);
        if (resourceDirs.isEmpty()) {
            return;
        }
        Set<String> allowlist = loadAllowlist(
                resolveTestResource(repoRoot, realRoot, "guardrails-config-allowlist.txt"));
        List<String> findings = new ArrayList<>();
        for (Path resourcesDir : resourceDirs) {
            List<Path> configs;
            try (Stream<Path> walk = Files.walk(resourcesDir)) {
                configs = walk.filter(p -> !Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS))
                        .filter(p -> p.getFileName() != null && isConfigFileName(p.getFileName().toString()))
                        .sorted()
                        .collect(Collectors.toList());
            }
            for (Path cfg : configs) {
                if (Files.isSymbolicLink(cfg) || !Files.isRegularFile(cfg)
                        || !isWithinRoot(cfg.toRealPath(), realRoot)) {
                    fail("Symlinked or out-of-root config file is not allowed: " + cfg);
                    return;
                }
                scanConfigFile(repoRoot, cfg, allowlist, findings);
            }
        }
        assertTrue(findings.isEmpty(),
                "Plaintext secret or hardcoded fallback found (use ${ENV_VAR}): " + findings);
    }

    @Test
    void flywayMigrationsMustStayImmutable() throws IOException, NoSuchAlgorithmException {
        Path repoRoot = findRepoRoot();
        Path realRoot = repoRoot.toRealPath();
        List<Path> migrationDirs = discoverResourceDirs(repoRoot, realRoot, true);
        if (migrationDirs.isEmpty()) {
            return;
        }
        Map<String, String> manifest = loadChecksums(
                resolveTestResource(repoRoot, realRoot, "guardrails-migration-checksums.txt"));
        Set<String> matchedManifestKeys = new HashSet<>();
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
                        || !isWithinRoot(sqlFile.toRealPath(), realRoot)) {
                    fail("Symlinked or out-of-root migration file is not allowed: " + sqlFile);
                    return;
                }
                String name = sqlFile.getFileName().toString();
                Matcher vm = FLYWAY_VER_RE.matcher(name);
                if (vm.matches()) {
                    Path parentDir = sqlFile.getParent() != null
                            ? sqlFile.getParent().toAbsolutePath().normalize() : migrationDir;
                    Set<String> seenVersions = seenVersionsByDir.computeIfAbsent(parentDir, k -> new HashSet<>());
                    String ver = normalizeFlywayVersion(vm.group(1));
                    assertTrue(seenVersions.add(ver),
                            "Duplicate Flyway migration version: " + ver + " (" + name + ")");
                }
                String relRepo = normalize(repoRoot.relativize(sqlFile.toAbsolutePath().normalize()).toString());
                String relMig = normalize(migrationDir.relativize(sqlFile).toString());
                String manifestKey = manifest.containsKey(relRepo) ? relRepo
                        : (manifest.containsKey(relMig) ? relMig : null);
                if (name.startsWith("R__") && manifestKey == null) {
                    continue;
                }
                String sha = sha256HexNormalized(sqlFile);
                if (manifestKey != null) {
                    matchedManifestKeys.add(manifestKey);
                    assertTrue(manifest.get(manifestKey).equals(sha),
                            "Archived Flyway migration modified: " + manifestKey + " (create a new migration)");
                } else {
                    String rawSql = readStringTolerant(sqlFile);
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
        List<String> lines;
        try (InputStream in = Files.newInputStream(cfg)) {
            lines = readLinesTolerant(in);
        }
        boolean isProperties = cfg.getFileName().toString().endsWith(".properties");
        List<int[]> indentStack = new ArrayList<>();
        List<String> keyStack = new ArrayList<>();
        int blockScalarIndent = -1;

        for (int i = 0; i < lines.size(); i++) {
            int ln = i + 1;
            String raw = lines.get(i);
            String trimmed = raw.trim();
            if (isProperties) {
                if (trimmed.isEmpty() || trimmed.startsWith("#") || trimmed.startsWith("!")) {
                    continue;
                }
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

            if (trimmed.isEmpty()) {
                continue;
            }
            int leadPos = 0;
            int leadIndent = 0;
            while (leadPos < raw.length()) {
                char c = raw.charAt(leadPos);
                if (c == ' ') {
                    leadIndent++;
                    leadPos++;
                } else if (c == '\t') {
                    leadIndent += 2;
                    leadPos++;
                } else {
                    break;
                }
            }
            boolean isDocMarker = isYamlDocMarker(trimmed);
            if (blockScalarIndent >= 0) {
                if (isDocMarker && leadIndent == 0) {
                    blockScalarIndent = -1;
                    indentStack.clear();
                    keyStack.clear();
                    continue;
                }
                if (leadIndent > blockScalarIndent) {
                    continue;
                }
                blockScalarIndent = -1;
            }
            if (isDocMarker) {
                indentStack.clear();
                keyStack.clear();
                continue;
            }
            if (trimmed.startsWith("#")) {
                continue;
            }

            int indent = leadIndent;
            int pos = leadPos;
            String work = raw.substring(pos);
            if ("-".equals(work) || (work.length() > 1 && work.charAt(0) == '-'
                    && (work.charAt(1) == ' ' || work.charAt(1) == '\t'))) {
                indent++;
                pos++;
                while (pos < raw.length() && (raw.charAt(pos) == ' ' || raw.charAt(pos) == '\t')) {
                    indent += raw.charAt(pos) == '\t' ? 2 : 1;
                    pos++;
                }
                work = raw.substring(pos).trim();
                if (work.isEmpty() || work.startsWith("#")) {
                    continue;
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
            if (YAML_BLOCK_SCALAR_RE.matcher(rawVal).matches()) {
                blockScalarIndent = leadIndent;
                continue;
            }
            if ((rawVal.startsWith("{") && rawVal.endsWith("}"))
                    || (rawVal.startsWith("[") && rawVal.endsWith("]"))) {
                scanYamlFlowValue(rel, ln, fullKey, parentKey, rawVal, allowlist, findings);
                continue;
            }
            checkConfigEntry(rel, ln, fullKey, parentKey, stripQuotes(rawVal), allowlist, findings);
        }
    }

    private static boolean isYamlDocMarker(String trimmed) {
        return "---".equals(trimmed) || trimmed.startsWith("--- ") || trimmed.startsWith("---\t")
                || "...".equals(trimmed) || trimmed.startsWith("... ") || trimmed.startsWith("...\t");
    }

    private static void scanYamlFlowValue(String rel, int ln, String fullKey, String parentKey, String rawVal,
            Set<String> allowlist, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        if (rawVal.startsWith("{") && rawVal.endsWith("}")) {
            scanYamlFlowMapping(rel, ln, fullKey, rawVal, allowlist, findings);
            return;
        }
        if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
            String inner = rawVal.substring(1, rawVal.length() - 1).trim();
            for (String item : splitFlowEntries(inner)) {
                scanYamlFlowValue(rel, ln, fullKey, parentKey, item, allowlist, findings);
            }
            return;
        }
        scanUrlCreds(rel, ln, fullKey, stripQuotes(rawVal), allowlist, findings);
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
            if ((subRawVal.startsWith("{") && subRawVal.endsWith("}"))
                    || (subRawVal.startsWith("[") && subRawVal.endsWith("]"))) {
                scanYamlFlowValue(rel, ln, subFullKey, parentLeaf, subRawVal, allowlist, findings);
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
        Matcher qm = JDBC_QUERY_CRED_RE.matcher(val);
        while (qm.find()) {
            if (isPlaintextSecretValue(qm.group(1))) {
                findings.add(rel + ":" + ln + " key=" + fullKey + " (url-credentials)");
                return;
            }
        }
    }

    private static boolean isPlaintextSecretValue(String val) {
        String s = val.trim();
        if (s.isEmpty() || "null".equalsIgnoreCase(s) || "~".equals(s)
                || "true".equalsIgnoreCase(s) || "false".equalsIgnoreCase(s)
                || MAVEN_PLACEHOLDER_RE.matcher(s).matches()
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

    private static List<Path> discoverResourceDirs(Path repoRoot, Path realRoot, boolean migrationsOnly)
            throws IOException {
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
                try {
                    if (!isWithinRoot(dir.toRealPath(), realRoot)) {
                        return FileVisitResult.SKIP_SUBTREE;
                    }
                } catch (IOException ex) {
                    return FileVisitResult.SKIP_SUBTREE;
                }
                Path dirName = dir.getFileName();
                if (!dir.equals(repoRoot) && dirName != null && IGNORED_DIRS.contains(dirName.toString())) {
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
        } catch (URISyntaxException ex) {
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

    private static Path resolveClasspathBaseDir(Path repoRoot, Path realRoot) {
        URL url = RepoGuardrailTest.class.getClassLoader().getResource("engineering-index.md");
        if (url != null && "file".equalsIgnoreCase(url.getProtocol())) {
            try {
                Path cpFile = Paths.get(url.toURI()).toAbsolutePath().normalize();
                if (!Files.isSymbolicLink(cpFile) && isWithinRoot(cpFile, repoRoot)
                        && isWithinRoot(cpFile.toRealPath(), realRoot) && cpFile.getParent() != null) {
                    return cpFile.getParent();
                }
            } catch (URISyntaxException | InvalidPathException | IOException ex) {
                return repoRoot;
            }
        }
        return repoRoot;
    }

    private static InputStream resolveTestResource(Path repoRoot, Path realRoot, String name)
            throws IOException {
        Path cwdFile = Paths.get("src", "test", "resources", name).toAbsolutePath().normalize();
        Path rootFile = repoRoot.resolve("src").resolve("test").resolve("resources").resolve(name);
        Path chosen = Files.isRegularFile(cwdFile) ? cwdFile : (Files.isRegularFile(rootFile) ? rootFile : null);
        if (chosen != null) {
            if (Files.isSymbolicLink(chosen) || !isWithinRoot(chosen.toRealPath(), realRoot)) {
                fail("Test resource escapes repository root: " + chosen);
                return null;
            }
            return Files.newInputStream(chosen);
        }
        return RepoGuardrailTest.class.getClassLoader().getResourceAsStream(name);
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

    private static String normalizeFlywayVersion(String rawVer) {
        String[] parts = rawVer.replace('_', '.').split("\\.");
        for (int i = 0; i < parts.length; i++) {
            parts[i] = parts[i].replaceFirst("^0+(?!$)", "");
        }
        return String.join(".", parts);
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

    private static List<String> readLinesTolerant(InputStream in) throws IOException {
        BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPLACE).onUnmappableCharacter(CodingErrorAction.REPLACE)));
        List<String> lines = new ArrayList<>();
        String line;
        while ((line = reader.readLine()) != null) {
            lines.add(line);
        }
        return lines;
    }

    private static String readStringTolerant(Path file) throws IOException {
        byte[] raw = Files.readAllBytes(file);
        return StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPLACE)
                .onUnmappableCharacter(CodingErrorAction.REPLACE)
                .decode(ByteBuffer.wrap(raw))
                .toString();
    }

    private static Set<String> loadAllowlist(InputStream in) throws IOException {
        if (in == null) {
            return Collections.emptySet();
        }
        try (InputStream stream = in) {
            return readLinesTolerant(stream).stream()
                    .map(String::trim)
                    .filter(l -> !l.isEmpty() && !l.startsWith("#"))
                    .collect(Collectors.toSet());
        }
    }

    private static Map<String, String> loadChecksums(InputStream in) throws IOException {
        if (in == null) {
            return Collections.emptyMap();
        }
        Map<String, String> map = new HashMap<>();
        List<String> lines;
        try (InputStream stream = in) {
            lines = readLinesTolerant(stream);
        }
        for (int i = 0; i < lines.size(); i++) {
            String line = lines.get(i).trim();
            if (line.isEmpty() || line.startsWith("#")) {
                continue;
            }
            int eq = line.indexOf('=');
            if (eq <= 0) {
                continue;
            }
            String key = normalize(line.substring(0, eq).trim());
            String val = line.substring(eq + 1).trim();
            if (map.containsKey(key)) {
                fail("Duplicate Flyway checksum manifest entry at line " + (i + 1) + ": " + key);
            }
            map.put(key, val);
        }
        return map;
    }

    private static String sha256HexNormalized(Path file) throws IOException, NoSuchAlgorithmException {
        byte[] raw = Files.readAllBytes(file);
        ByteArrayOutputStream out = new ByteArrayOutputStream(raw.length);
        for (int i = 0; i < raw.length; i++) {
            byte b = raw[i];
            if (b == 0x0D) {
                out.write(0x0A);
                if (i + 1 < raw.length && raw[i + 1] == 0x0A) {
                    i++;
                }
            } else {
                out.write(b);
            }
        }
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(out.toByteArray());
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

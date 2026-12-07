package {{ROOT_PACKAGE}}.guardrails;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;
import org.junit.jupiter.api.Assertions;

/**
 * [engineering-guardrails] Shared JDK 8+ guardrail utilities (zero external dependencies).
 * Provides root/resource resolution, symlink containment, tolerant UTF-8 I/O, manifest parsing,
 * glob counter evaluation, SHA-256 LF normalization, and warn/enforce reporting.
 *
 * @guardrails-version 3.1.0
 * @guardrails-managed
 */
final class GuardrailSupport {

    static final Set<String> IGNORED_DIRS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            ".git", "node_modules", "target", "build", "dist", "out", ".gradle", ".venv", "venv",
            "__pycache__", ".next", ".nuxt", ".turbo", ".tox", ".nox", ".pytest_cache",
            ".mypy_cache", ".ruff_cache", "coverage", "htmlcov", ".guardrails")));
    private static final boolean IS_WINDOWS =
            System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
    private static final List<String> DEFAULT_MIGRATION_SUBDIRS =
            Collections.singletonList("db/migration");

    private GuardrailSupport() {
    }

    static String normalize(String path) {
        return path.replace('\\', '/');
    }

    static Path findRepoRoot() {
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
                || Files.exists(dir.resolve("settings.gradle.kts"))
                || Files.exists(dir.resolve(".guardrails").resolve("manifest.json"));
    }

    static boolean isWithinRoot(Path candidate, Path root) {
        String c = normalize(candidate.toAbsolutePath().normalize().toString());
        String r = normalize(root.toAbsolutePath().normalize().toString());
        if (IS_WINDOWS) {
            c = c.toLowerCase(Locale.ROOT);
            r = r.toLowerCase(Locale.ROOT);
        }
        return c.equals(r) || c.startsWith(r.endsWith("/") ? r : r + "/");
    }

    static List<String> readLinesTolerant(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file)) {
            return readLinesTolerant(in);
        }
    }

    static List<String> readLinesTolerant(InputStream in) throws IOException {
        BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPLACE)
                .onUnmappableCharacter(CodingErrorAction.REPLACE)));
        List<String> lines = new ArrayList<>();
        String line;
        while ((line = reader.readLine()) != null) {
            lines.add(line);
        }
        return lines;
    }

    static String readStringTolerant(Path file) throws IOException {
        byte[] raw = Files.readAllBytes(file);
        return StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPLACE)
                .onUnmappableCharacter(CodingErrorAction.REPLACE)
                .decode(ByteBuffer.wrap(raw))
                .toString();
    }

    static List<String> resolveTestResourceLines(Class<?> owner, Path repoRoot, String name) throws IOException {
        Path realRoot = repoRoot.toRealPath();
        Path chosen = findExistingTestResource(repoRoot, realRoot, name);
        if (chosen != null) {
            return readLinesTolerant(chosen);
        }
        try (InputStream in = owner.getClassLoader().getResourceAsStream(name)) {
            if (in == null) {
                return null;
            }
            return readLinesTolerant(in);
        }
    }

    static Path resolveTestResourcePath(Path repoRoot, String name) throws IOException {
        Path realRoot = repoRoot.toRealPath();
        Path existing = findExistingTestResource(repoRoot, realRoot, name);
        if (existing != null) {
            return existing;
        }
        Path cwd = Paths.get("").toAbsolutePath().normalize();
        Path cwdRes = cwd.resolve("src").resolve("test").resolve("resources");
        Path rootRes = repoRoot.resolve("src").resolve("test").resolve("resources");
        if (Files.isDirectory(cwdRes, LinkOption.NOFOLLOW_LINKS)
                && isWithinRoot(cwdRes.toRealPath(), realRoot)) {
            return cwdRes.resolve(name);
        }
        if (Files.isDirectory(rootRes, LinkOption.NOFOLLOW_LINKS)
                && isWithinRoot(rootRes.toRealPath(), realRoot)) {
            return rootRes.resolve(name);
        }
        Path cwdTest = cwd.resolve("src").resolve("test");
        if (Files.isDirectory(cwdTest, LinkOption.NOFOLLOW_LINKS)
                && isWithinRoot(cwdTest.toRealPath(), realRoot)) {
            return cwdRes.resolve(name);
        }
        return rootRes.resolve(name);
    }

    private static Path findExistingTestResource(Path repoRoot, Path realRoot, String name) throws IOException {
        Path cwdFile = Paths.get("src", "test", "resources", name).toAbsolutePath().normalize();
        Path rootFile = repoRoot.resolve("src").resolve("test").resolve("resources").resolve(name);
        for (Path candidate : Arrays.asList(cwdFile, rootFile)) {
            if (Files.exists(candidate, LinkOption.NOFOLLOW_LINKS)) {
                if (Files.isSymbolicLink(candidate) || !Files.isRegularFile(candidate)
                        || !isWithinRoot(candidate.toRealPath(), realRoot)) {
                    Assertions.fail("Test resource escapes repository root: " + candidate);
                    return null;
                }
                return candidate;
            }
        }
        return null;
    }

    static List<Path> discoverResourceDirs(Path repoRoot, List<String> subdirs) throws IOException {
        Path realRoot = repoRoot.toRealPath();
        Path resourcesSuffix = Paths.get("src", "main", "resources");
        List<Path> targetSuffixes = new ArrayList<>();
        if (subdirs != null) {
            for (String sub : subdirs) {
                String cleaned = normalize(sub == null ? "" : sub.trim()).replaceAll("^/+|/+$", "");
                if (!cleaned.isEmpty()) {
                    targetSuffixes.add(resourcesSuffix.resolve(cleaned).normalize());
                }
            }
        }
        boolean matchSubdirs = subdirs != null && !subdirs.isEmpty();
        if (matchSubdirs && targetSuffixes.isEmpty()) {
            return Collections.emptyList();
        }
        List<Path> found = new ArrayList<>();
        Files.walkFileTree(repoRoot, new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                if (!isSafeDir(dir, repoRoot, realRoot)) {
                    return FileVisitResult.SKIP_SUBTREE;
                }
                Path norm = dir.toAbsolutePath().normalize();
                if (!matchSubdirs && norm.endsWith(resourcesSuffix)) {
                    found.add(norm);
                    return FileVisitResult.SKIP_SUBTREE;
                }
                if (matchSubdirs) {
                    for (Path suffix : targetSuffixes) {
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

    private static boolean isSafeDir(Path dir, Path repoRoot, Path realRoot) {
        if (Files.isSymbolicLink(dir)) {
            return false;
        }
        try {
            if (!isWithinRoot(dir.toRealPath(), realRoot)) {
                return false;
            }
        } catch (IOException ex) {
            return false;
        }
        Path dirName = dir.getFileName();
        return dir.equals(repoRoot) || dirName == null || !IGNORED_DIRS.contains(dirName.toString());
    }

    static String sha256HexNormalized(Path file) throws IOException, NoSuchAlgorithmException {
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
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }

    static Map<String, Object> readManifestJson(Path repoRoot) {
        try {
            Path realRoot = repoRoot.toRealPath();
            Path manifest = repoRoot.resolve(".guardrails").resolve("manifest.json");
            if (!Files.exists(manifest, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(manifest)
                    || !Files.isRegularFile(manifest) || !isWithinRoot(manifest.toRealPath(), realRoot)) {
                return Collections.emptyMap();
            }
            String json = readStringTolerant(manifest);
            return new JsonParser(json).parseTopObject();
        } catch (IOException | IllegalArgumentException ex) {
            return Collections.emptyMap();
        }
    }

    static List<String> getMigrationSubdirs(Path repoRoot) {
        Object raw = readManifestJson(repoRoot).get("migrationSubdirs");
        if (raw instanceof List<?>) {
            List<String> out = new ArrayList<>();
            for (Object item : (List<?>) raw) {
                if (item instanceof String && !((String) item).trim().isEmpty()) {
                    out.add(((String) item).trim());
                }
            }
            if (!out.isEmpty()) {
                return out;
            }
        }
        return DEFAULT_MIGRATION_SUBDIRS;
    }

    static List<Pattern> getSecretSafePatterns(Path repoRoot) {
        Object raw = readManifestJson(repoRoot).get("secretSafePatterns");
        if (!(raw instanceof List<?>)) {
            return Collections.emptyList();
        }
        List<Pattern> out = new ArrayList<>();
        for (Object item : (List<?>) raw) {
            if (item instanceof String) {
                String pat = ((String) item).trim();
                if (!pat.isEmpty()) {
                    try {
                        out.add(Pattern.compile(pat));
                    } catch (PatternSyntaxException ex) {
                        Assertions.fail("Invalid regex in .guardrails/manifest.json secretSafePatterns: " + pat);
                    }
                }
            }
        }
        return Collections.unmodifiableList(out);
    }

    static boolean isWarnMode(Path repoRoot) {
        String prop = System.getProperty("guardrails.mode");
        if (prop != null && !prop.trim().isEmpty()) {
            return "warn".equalsIgnoreCase(prop.trim());
        }
        Object mode = readManifestJson(repoRoot).get("mode");
        return mode instanceof String && "warn".equalsIgnoreCase(((String) mode).trim());
    }

    static boolean isFixMode() {
        return "true".equalsIgnoreCase(System.getProperty("guardrails.fix"));
    }

    static boolean isBootstrapMode() {
        return "true".equalsIgnoreCase(System.getProperty("guardrails.bootstrap"));
    }

    static void reportOrFail(Path repoRoot, String header, List<String> violations) {
        if (violations == null || violations.isEmpty()) {
            return;
        }
        String msg = header + ":\n - " + String.join("\n - ", violations);
        if (isWarnMode(repoRoot)) {
            System.out.println("[WARN] " + msg);
            return;
        }
        Assertions.fail(msg);
    }

    static Map<String, Integer> resolveManifestCounters(Path repoRoot) throws IOException {
        Object rawCounters = readManifestJson(repoRoot).get("counters");
        if (!(rawCounters instanceof Map<?, ?>)) {
            return Collections.emptyMap();
        }
        Map<String, Pattern> compiled = new LinkedHashMap<>();
        Map<String, Integer> counts = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : ((Map<?, ?>) rawCounters).entrySet()) {
            if (entry.getKey() instanceof String && entry.getValue() instanceof String) {
                String key = ((String) entry.getKey()).trim();
                String glob = ((String) entry.getValue()).trim();
                if (!key.isEmpty() && !glob.isEmpty()) {
                    Pattern compiledGlob = compileGlob(glob);
                    if (compiledGlob != null) {
                        compiled.put(key, compiledGlob);
                        counts.put(key, 0);
                    }
                }
            }
        }
        if (compiled.isEmpty()) {
            return Collections.emptyMap();
        }
        Path realRoot = repoRoot.toRealPath();
        Files.walkFileTree(repoRoot, new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                return isSafeDir(dir, repoRoot, realRoot)
                        ? FileVisitResult.CONTINUE : FileVisitResult.SKIP_SUBTREE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                if (Files.isSymbolicLink(file) || !Files.isRegularFile(file)) {
                    return FileVisitResult.CONTINUE;
                }
                try {
                    if (!isWithinRoot(file.toRealPath(), realRoot)) {
                        return FileVisitResult.CONTINUE;
                    }
                } catch (IOException ex) {
                    return FileVisitResult.CONTINUE;
                }
                String rel = normalize(repoRoot.relativize(file.toAbsolutePath().normalize()).toString());
                for (Map.Entry<String, Pattern> entry : compiled.entrySet()) {
                    if (entry.getValue().matcher(rel).matches()) {
                        counts.put(entry.getKey(), counts.get(entry.getKey()) + 1);
                    }
                }
                return FileVisitResult.CONTINUE;
            }
        });
        return counts;
    }

    private static Pattern compileGlob(String glob) {
        String g = normalize(glob).replaceAll("^\\./+", "").replaceAll("^/+", "");
        if (g.isEmpty() || Arrays.asList(g.split("/")).contains("..")) {
            return null;
        }
        StringBuilder re = new StringBuilder("^");
        for (int i = 0; i < g.length(); i++) {
            char c = g.charAt(i);
            if (c == '*') {
                if (i + 1 < g.length() && g.charAt(i + 1) == '*') {
                    if (i + 2 < g.length() && g.charAt(i + 2) == '/') {
                        re.append("(?:.*/)?");
                        i += 2;
                    } else {
                        re.append(".*");
                        i++;
                    }
                } else {
                    re.append("[^/]*");
                }
            } else if (c == '?') {
                re.append("[^/]");
            } else {
                if ("\\.^$+{}[]()|".indexOf(c) >= 0) {
                    re.append('\\');
                }
                re.append(c);
            }
        }
        re.append('$');
        return Pattern.compile(re.toString());
    }

    private static final class JsonParser {
        private final String src;
        private int pos;

        private JsonParser(String src) {
            this.src = src == null ? "" : src;
        }

        private Map<String, Object> parseTopObject() {
            skipWs();
            if (pos >= src.length() || src.charAt(pos) != '{') {
                return Collections.emptyMap();
            }
            Map<String, Object> result = parseObject();
            skipWs();
            if (pos != src.length()) {
                throw new IllegalArgumentException("Trailing JSON content");
            }
            return result;
        }

        private Object parseValue() {
            skipWs();
            if (pos >= src.length()) {
                throw new IllegalArgumentException("Unexpected end of JSON");
            }
            char c = src.charAt(pos);
            if (c == '{') {
                return parseObject();
            }
            if (c == '[') {
                return parseArray();
            }
            if (c == '"') {
                return parseString();
            }
            if (c == 't' && src.startsWith("true", pos)) {
                pos += 4;
                return Boolean.TRUE;
            }
            if (c == 'f' && src.startsWith("false", pos)) {
                pos += 5;
                return Boolean.FALSE;
            }
            if (c == 'n' && src.startsWith("null", pos)) {
                pos += 4;
                return null;
            }
            return parseNumber();
        }

        private Map<String, Object> parseObject() {
            expect('{');
            Map<String, Object> map = new HashMap<>();
            skipWs();
            if (peek('}')) {
                pos++;
                return map;
            }
            while (true) {
                skipWs();
                String key = parseString();
                skipWs();
                expect(':');
                Object val = parseValue();
                map.put(key, val);
                skipWs();
                if (peek(',')) {
                    pos++;
                } else if (peek('}')) {
                    pos++;
                    return map;
                } else {
                    throw new IllegalArgumentException("Expected ',' or '}' at " + pos);
                }
            }
        }

        private List<Object> parseArray() {
            expect('[');
            List<Object> list = new ArrayList<>();
            skipWs();
            if (peek(']')) {
                pos++;
                return list;
            }
            while (true) {
                list.add(parseValue());
                skipWs();
                if (peek(',')) {
                    pos++;
                } else if (peek(']')) {
                    pos++;
                    return list;
                } else {
                    throw new IllegalArgumentException("Expected ',' or ']' at " + pos);
                }
            }
        }

        private String parseString() {
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (pos < src.length()) {
                char c = src.charAt(pos++);
                if (c == '"') {
                    return sb.toString();
                }
                if (c == '\\') {
                    if (pos >= src.length()) {
                        throw new IllegalArgumentException("Unterminated escape");
                    }
                    char esc = src.charAt(pos++);
                    switch (esc) {
                        case '"':
                        case '\\':
                        case '/':
                            sb.append(esc);
                            break;
                        case 'b':
                            sb.append('\b');
                            break;
                        case 'f':
                            sb.append('\f');
                            break;
                        case 'n':
                            sb.append('\n');
                            break;
                        case 'r':
                            sb.append('\r');
                            break;
                        case 't':
                            sb.append('\t');
                            break;
                        case 'u':
                            if (pos + 4 > src.length()) {
                                throw new IllegalArgumentException("Invalid unicode escape");
                            }
                            sb.append((char) Integer.parseInt(src.substring(pos, pos + 4), 16));
                            pos += 4;
                            break;
                        default:
                            throw new IllegalArgumentException("Invalid escape: " + esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string");
        }

        private Number parseNumber() {
            int start = pos;
            if (peek('-')) {
                pos++;
            }
            while (pos < src.length() && Character.isDigit(src.charAt(pos))) {
                pos++;
            }
            boolean isFloat = false;
            if (peek('.')) {
                isFloat = true;
                pos++;
                while (pos < src.length() && Character.isDigit(src.charAt(pos))) {
                    pos++;
                }
            }
            if (peek('e') || peek('E')) {
                isFloat = true;
                pos++;
                if (peek('+') || peek('-')) {
                    pos++;
                }
                while (pos < src.length() && Character.isDigit(src.charAt(pos))) {
                    pos++;
                }
            }
            String num = src.substring(start, pos);
            if (num.isEmpty()) {
                throw new IllegalArgumentException("Unexpected char at " + pos);
            }
            return isFloat ? Double.valueOf(num) : Long.valueOf(num);
        }

        private void skipWs() {
            while (pos < src.length() && Character.isWhitespace(src.charAt(pos))) {
                pos++;
            }
        }

        private boolean peek(char ch) {
            return pos < src.length() && src.charAt(pos) == ch;
        }

        private void expect(char ch) {
            if (pos >= src.length() || src.charAt(pos) != ch) {
                throw new IllegalArgumentException("Expected '" + ch + "' at " + pos);
            }
            pos++;
        }
    }
}

package {{ROOT_PACKAGE}}.guardrails;

import static org.junit.jupiter.api.Assertions.fail;

import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;

/**
 * [engineering-guardrails] Standalone JUnit 5 index guardrail (JDK 8+, zero extra dependencies).
 * Verifies engineering-index.md line budget, relative links, golden-paths, and manifest counters.
 * Supports -Dguardrails.fix=true and -Dguardrails.mode=warn (or .guardrails/manifest.json).
 *
 * @guardrails-version 3.1.0
 * @guardrails-managed
 */
public class IndexGuardrailTest {

    private static final int MAX_INDEX_LINES = 120;
    private static final Pattern GOLDEN_PATH_RE =
            Pattern.compile("<!--\\s*GUARDRAIL:\\s*golden-path=([^\\s>]+)\\s*-->");
    private static final Pattern COUNTER_RE =
            Pattern.compile("(<!--\\s*GUARDRAIL:\\s*)([a-zA-Z0-9_-]+)=(\\d+)(\\s*-->)");
    private static final Pattern INLINE_BACKTICK_RE = Pattern.compile("`[^`\\r\\n]+`");
    private static final Pattern LINK_TITLE_RE = Pattern.compile("^(.*?)\\s+(?:\"[^\"]*\"|'[^']*')\\s*$");
    private static final Pattern FENCE_OPEN_RE = Pattern.compile("^(`{3,}|~{3,})(.*)$");

    @Test
    void engineeringIndexMustStayValid() throws IOException {
        Path repoRoot = GuardrailSupport.findRepoRoot();
        Path realRoot = repoRoot.toRealPath();
        Path indexFile = resolveIndexFile(repoRoot);
        List<String> lines;
        Path baseDir;
        if (indexFile != null) {
            if (Files.isSymbolicLink(indexFile) || !GuardrailSupport.isWithinRoot(indexFile, repoRoot)
                    || !GuardrailSupport.isWithinRoot(indexFile.toRealPath(), realRoot)) {
                fail("Engineering index file escapes repository root: " + indexFile);
                return;
            }
            lines = GuardrailSupport.readLinesTolerant(indexFile);
            baseDir = indexFile.getParent() != null ? indexFile.getParent() : repoRoot;
        } else {
            lines = GuardrailSupport.resolveTestResourceLines(
                    IndexGuardrailTest.class, repoRoot, "engineering-index.md");
            if (lines == null) {
                fail("Expected engineering-index.md in docs/ai-context/, src/test/resources/, "
                        + "scripts/guardrails/, or classpath");
                return;
            }
            baseDir = resolveClasspathBaseDir(repoRoot, realRoot);
        }

        Map<String, Integer> counters = GuardrailSupport.resolveManifestCounters(repoRoot);
        if (GuardrailSupport.isFixMode() && indexFile != null && !counters.isEmpty()) {
            int fixed = fixDriftedCounters(indexFile, lines, counters);
            if (fixed > 0) {
                System.out.println("[FIXED] Updated " + fixed + " counter(s) in " + indexFile.getFileName());
                lines = GuardrailSupport.readLinesTolerant(indexFile);
            }
        }

        List<String> violations = validateIndexLines(repoRoot, realRoot, baseDir, lines, counters);
        GuardrailSupport.reportOrFail(repoRoot, "engineering-index.md violations", violations);
    }

    private static List<String> validateIndexLines(Path repoRoot, Path realRoot, Path baseDir,
            List<String> lines, Map<String, Integer> counters) {
        List<String> violations = new ArrayList<>();
        if (lines.size() > MAX_INDEX_LINES) {
            violations.add("line-budget: engineering-index.md has " + lines.size()
                    + " lines (limit: " + MAX_INDEX_LINES + ")");
        }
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

            String cleanedLine = INLINE_BACKTICK_RE.matcher(rawLine).replaceAll("");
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
                if (!target.isEmpty()) {
                    checkedCount++;
                    if (!isValidTarget(repoRoot, realRoot, baseDir.resolve(target), false)) {
                        violations.add("broken-link line " + ln + ": " + rawTarget.trim());
                    }
                }
            }
            Matcher cm = COUNTER_RE.matcher(cleanedLine);
            while (cm.find()) {
                checkedCount++;
                String key = cm.group(2);
                int actual = Integer.parseInt(cm.group(3));
                if (!counters.containsKey(key)) {
                    violations.add("unknown-counter line " + ln + ": unregistered key '" + key + "'");
                } else if (actual != counters.get(key)) {
                    violations.add("counter-drift line " + ln + ": '" + key + "' expected "
                            + counters.get(key) + " (Run: mvn test -Dguardrails.fix=true)");
                }
            }
        }
        if (fenceChar != null) {
            violations.add("unclosed-fence: unclosed code fence in engineering-index.md");
        }
        if (checkedCount == 0 && violations.isEmpty()) {
            violations.add("empty-checks: engineering-index.md has 0 verifiable links, golden-paths, or counters");
        }
        return violations;
    }

    private static int fixDriftedCounters(Path indexFile, List<String> lines, Map<String, Integer> counters)
            throws IOException {
        int fixed = 0;
        List<String> updated = new ArrayList<>(lines.size());
        String fenceChar = null;
        int fenceLen = 0;
        for (String rawLine : lines) {
            String trimmed = rawLine.trim();
            if (fenceChar == null) {
                Matcher fm = FENCE_OPEN_RE.matcher(trimmed);
                if (fm.matches()) {
                    String marker = fm.group(1);
                    if (!(marker.charAt(0) == '`' && fm.group(2).contains(marker))) {
                        fenceChar = marker.substring(0, 1);
                        fenceLen = marker.length();
                    }
                    updated.add(rawLine);
                    continue;
                }
            } else {
                if (trimmed.length() >= fenceLen && isFenceClosing(trimmed, fenceChar.charAt(0), fenceLen)) {
                    fenceChar = null;
                }
                updated.add(rawLine);
                continue;
            }
            StringBuilder out = new StringBuilder(rawLine.length());
            Matcher bt = INLINE_BACKTICK_RE.matcher(rawLine);
            int pos = 0;
            while (bt.find()) {
                fixed += replaceCountersInSlice(rawLine.substring(pos, bt.start()), counters, out);
                out.append(bt.group());
                pos = bt.end();
            }
            fixed += replaceCountersInSlice(rawLine.substring(pos), counters, out);
            updated.add(out.toString());
        }
        if (fixed > 0) {
            String orig = GuardrailSupport.readStringTolerant(indexFile);
            String eol = orig.contains("\r\n") ? "\r\n" : "\n";
            boolean trailingEol = orig.endsWith("\n") || orig.endsWith("\r");
            String body = String.join(eol, updated) + (trailingEol ? eol : "");
            Files.write(indexFile, body.getBytes(StandardCharsets.UTF_8));
        }
        return fixed;
    }

    private static int replaceCountersInSlice(String slice, Map<String, Integer> counters, StringBuilder out) {
        Matcher cm = COUNTER_RE.matcher(slice);
        int fixed = 0;
        int last = 0;
        while (cm.find()) {
            out.append(slice, last, cm.start());
            String key = cm.group(2);
            int curVal = Integer.parseInt(cm.group(3));
            Integer expected = counters.get(key);
            if (expected != null && curVal != expected.intValue()) {
                out.append(cm.group(1)).append(key).append('=').append(expected).append(cm.group(4));
                fixed++;
            } else {
                out.append(cm.group());
            }
            last = cm.end();
        }
        out.append(slice, last, slice.length());
        return fixed;
    }

    private static Path resolveClasspathBaseDir(Path repoRoot, Path realRoot) {
        URL url = IndexGuardrailTest.class.getClassLoader().getResource("engineering-index.md");
        if (url != null && "file".equalsIgnoreCase(url.getProtocol())) {
            try {
                Path cpFile = Paths.get(url.toURI()).toAbsolutePath().normalize();
                if (!Files.isSymbolicLink(cpFile) && GuardrailSupport.isWithinRoot(cpFile, repoRoot)
                        && GuardrailSupport.isWithinRoot(cpFile.toRealPath(), realRoot)
                        && cpFile.getParent() != null) {
                    return cpFile.getParent();
                }
            } catch (URISyntaxException | InvalidPathException | IOException ex) {
                return repoRoot;
            }
        }
        return repoRoot;
    }

    private static boolean isValidTarget(Path repoRoot, Path realRoot, Path candidate, boolean requireNonBlankFile) {
        try {
            Path norm = candidate.toAbsolutePath().normalize();
            if (!GuardrailSupport.isWithinRoot(norm, repoRoot) || !Files.exists(norm)) {
                return false;
            }
            Path real = norm.toRealPath();
            if (!GuardrailSupport.isWithinRoot(real, realRoot)) {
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
                if (--depth == 0) {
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

    private static Path resolveIndexFile(Path root) {
        Path cwd = Paths.get("").toAbsolutePath().normalize();
        for (Path p : Arrays.asList(
                root.resolve("docs").resolve("ai-context").resolve("engineering-index.md"),
                cwd.resolve("src").resolve("test").resolve("resources").resolve("engineering-index.md"),
                root.resolve("src").resolve("test").resolve("resources").resolve("engineering-index.md"),
                cwd.resolve("scripts").resolve("guardrails").resolve("engineering-index.md"),
                root.resolve("scripts").resolve("guardrails").resolve("engineering-index.md"))) {
            if (Files.exists(p, LinkOption.NOFOLLOW_LINKS)
                    && (Files.isSymbolicLink(p) || Files.isRegularFile(p))) {
                return p;
            }
        }
        return null;
    }
}

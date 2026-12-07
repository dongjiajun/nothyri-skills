package {{ROOT_PACKAGE}}.guardrails;

import static org.junit.jupiter.api.Assertions.fail;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

/**
 * [engineering-guardrails] Standalone JUnit 5 config secret guardrail (JDK 8+, zero extra dependencies).
 * Scans multi-module Spring YAML and Properties config files for plaintext secrets without printing values.
 * Supports guardrails-config-allowlist.txt, ClassLoader fallback, and warn/enforce modes.
 *
 * @guardrails-version 3.1.0
 * @guardrails-managed
 */
public class ConfigSecretGuardrailTest {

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
    private static final Pattern PLACEHOLDER_WORD_RE = Pattern.compile(
            "(?i)^(yes|no|none|changeme|change_me|your_.*|placeholder|example)$");
    private static final Pattern YAML_BLOCK_SCALAR_RE =
            Pattern.compile("^[|>](?:[+-]?[1-9]?|[1-9]?[+-]?)$");
    private static final Pattern SAFE_SECRET_WRAPPER_RE = Pattern.compile(
            "^(?i)(?:ENC|DEC|CIPHER|ENCRYPT(?:ED)?|SM4|AES|RSA|KMS|VAULT)\\s*=?\\s*"
            + "(?:\\([^)\\r\\n]*\\)|\\[[^\\]\\r\\n]*\\]|\\{[^}\\r\\n]*\\})$");
    private static final Pattern SAFE_SECRET_SCHEME_RE = Pattern.compile(
            "^(?i)(?:(?:kms|vault|sm|secretsmanager|aws-sm|gcp-sm|azure-kv|nacos|apollo)://"
            + "|ref\\+[a-z0-9_-]+://|arn:aws:(?:secretsmanager|kms|ssm):)\\S+$");

    @Test
    void configFilesMustNotContainPlaintextSecrets() throws IOException {
        Path repoRoot = GuardrailSupport.findRepoRoot();
        Path realRoot = repoRoot.toRealPath();
        List<Path> resourceDirs = GuardrailSupport.discoverResourceDirs(repoRoot, Collections.emptyList());
        if (resourceDirs.isEmpty()) {
            return;
        }
        Set<String> allowlist = loadAllowlist(GuardrailSupport.resolveTestResourceLines(
                ConfigSecretGuardrailTest.class, repoRoot, "guardrails-config-allowlist.txt"));
        List<Pattern> safePatterns = GuardrailSupport.getSecretSafePatterns(repoRoot);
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
                        || !GuardrailSupport.isWithinRoot(cfg.toRealPath(), realRoot)) {
                    fail("Symlinked or out-of-root config file is not allowed: " + cfg);
                    return;
                }
                scanConfigFile(repoRoot, cfg, allowlist, safePatterns, findings);
            }
        }
        GuardrailSupport.reportOrFail(
                repoRoot,
                "Plaintext secret or hardcoded fallback found (use ${ENV_VAR}, "
                + "or add custom cipher format to manifest secretSafePatterns)",
                findings);
    }

    private static void scanConfigFile(Path repoRoot, Path cfg, Set<String> allowlist,
            List<Pattern> safePatterns, List<String> findings)
            throws IOException {
        String rel = GuardrailSupport.normalize(
                repoRoot.relativize(cfg.toAbsolutePath().normalize()).toString());
        List<String> lines = GuardrailSupport.readLinesTolerant(cfg);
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
                    scanUrlCreds(rel, ln, trimmed, trimmed, allowlist, safePatterns, findings);
                    continue;
                }
                String fullKey = stripQuotes(trimmed.substring(0, sep).trim());
                String val = stripQuotes(trimmed.substring(sep + 1).trim());
                checkConfigEntry(rel, ln, fullKey, "", val, allowlist, safePatterns, findings);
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
                scanUrlCreds(rel, ln, parentKey, stripYamlComment(work), allowlist, safePatterns, findings);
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
                scanYamlFlowValue(rel, ln, fullKey, parentKey, rawVal, allowlist, safePatterns, findings);
                continue;
            }
            checkConfigEntry(rel, ln, fullKey, parentKey, stripQuotes(rawVal), allowlist, safePatterns, findings);
        }
    }

    private static boolean isYamlDocMarker(String trimmed) {
        return "---".equals(trimmed) || trimmed.startsWith("--- ") || trimmed.startsWith("---\t")
                || "...".equals(trimmed) || trimmed.startsWith("... ") || trimmed.startsWith("...\t");
    }

    private static void scanYamlFlowValue(String rel, int ln, String fullKey, String parentKey, String rawVal,
            Set<String> allowlist, List<Pattern> safePatterns, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        if (rawVal.startsWith("{") && rawVal.endsWith("}")) {
            scanYamlFlowMapping(rel, ln, fullKey, rawVal, allowlist, safePatterns, findings);
            return;
        }
        if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
            String inner = rawVal.substring(1, rawVal.length() - 1).trim();
            for (String item : splitFlowEntries(inner)) {
                scanYamlFlowValue(rel, ln, fullKey, parentKey, item, allowlist, safePatterns, findings);
            }
            return;
        }
        scanUrlCreds(rel, ln, fullKey, stripQuotes(rawVal), allowlist, safePatterns, findings);
    }

    private static void scanYamlFlowMapping(String rel, int ln, String fullKey, String flowVal,
            Set<String> allowlist, List<Pattern> safePatterns, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        String parentLeaf = fullKey.contains(".") ? fullKey.substring(fullKey.lastIndexOf('.') + 1) : fullKey;
        String inner = flowVal.substring(1, flowVal.length() - 1).trim();
        for (String entry : splitFlowEntries(inner)) {
            int subSep = findYamlSep(entry);
            if (subSep <= 0) {
                scanUrlCreds(rel, ln, fullKey, entry, allowlist, safePatterns, findings);
                continue;
            }
            String subKey = stripQuotes(entry.substring(0, subSep).trim());
            String subRawVal = entry.substring(subSep + 1).trim();
            String subFullKey = fullKey + "." + subKey;
            if ((subRawVal.startsWith("{") && subRawVal.endsWith("}"))
                    || (subRawVal.startsWith("[") && subRawVal.endsWith("]"))) {
                scanYamlFlowValue(rel, ln, subFullKey, parentLeaf, subRawVal, allowlist, safePatterns, findings);
            } else {
                checkConfigEntry(
                        rel, ln, subFullKey, parentLeaf, stripQuotes(subRawVal), allowlist, safePatterns, findings);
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
            String val, Set<String> allowlist, List<Pattern> safePatterns, List<String> findings) {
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
        if ((leafSensitive || wrappedSensitive) && isPlaintextSecretValue(val, safePatterns)) {
            findings.add(rel + ":" + ln + " key=" + fullKey);
            return;
        }
        scanUrlCreds(rel, ln, fullKey, val, allowlist, safePatterns, findings);
    }

    private static void scanUrlCreds(String rel, int ln, String fullKey, String val,
            Set<String> allowlist, List<Pattern> safePatterns, List<String> findings) {
        if (allowlist.contains(rel + "|" + fullKey)) {
            return;
        }
        Matcher m = URL_CRED_RE.matcher(val);
        while (m.find()) {
            if (isPlaintextSecretValue(m.group(1), safePatterns)) {
                findings.add(rel + ":" + ln + " key=" + fullKey + " (url-credentials)");
                return;
            }
        }
        Matcher qm = JDBC_QUERY_CRED_RE.matcher(val);
        while (qm.find()) {
            if (isPlaintextSecretValue(qm.group(1), safePatterns)) {
                findings.add(rel + ":" + ln + " key=" + fullKey + " (url-credentials)");
                return;
            }
        }
    }

    private static boolean isPlaintextSecretValue(String val, List<Pattern> safePatterns) {
        String s = val.trim();
        if (s.isEmpty() || "null".equalsIgnoreCase(s) || "~".equals(s)
                || "true".equalsIgnoreCase(s) || "false".equalsIgnoreCase(s)
                || PLACEHOLDER_WORD_RE.matcher(s).matches()
                || MAVEN_PLACEHOLDER_RE.matcher(s).matches()
                || (s.startsWith("<") && s.endsWith(">"))
                || s.startsWith("{cipher}")
                || SAFE_SECRET_WRAPPER_RE.matcher(s).matches()
                || SAFE_SECRET_SCHEME_RE.matcher(s).matches()) {
            return false;
        }
        for (Pattern p : safePatterns) {
            if (p.matcher(s).find()) {
                return false;
            }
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
                if (isPlaintextSecretValue(fallback, safePatterns)) {
                    return true;
                }
            }
            idx = pos + 1;
        }
        String cleaned = literal.toString().replaceAll("(?i)\\b(?:Bearer|Basic|Token)\\b", "")
                .replaceAll("[\\s:_./,-]+", "");
        return !cleaned.isEmpty();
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

    private static boolean isEscaped(String s, int idx) {
        int bs = 0;
        for (int i = idx - 1; i >= 0 && s.charAt(i) == '\\'; i--) {
            bs++;
        }
        return (bs % 2) == 1;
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

    private static boolean isConfigFileName(String name) {
        boolean baseMatch = (name.startsWith("application") || name.startsWith("bootstrap"))
                && (name.endsWith(".yml") || name.endsWith(".yaml") || name.endsWith(".properties"));
        if (!baseMatch) {
            return false;
        }
        return !name.matches("(?i).*\\.(?:example|sample|template)\\.(?:ya?ml|properties)$")
                && !name.matches("(?i)^(?:application|bootstrap)-(?:example|sample|template)\\.(?:ya?ml|properties)$");
    }

    private static String stripQuotes(String s) {
        if (s.length() >= 2 && ((s.startsWith("\"") && s.endsWith("\""))
                || (s.startsWith("'") && s.endsWith("'")))) {
            return s.substring(1, s.length() - 1);
        }
        return s;
    }

    private static Set<String> loadAllowlist(List<String> lines) {
        if (lines == null || lines.isEmpty()) {
            return Collections.emptySet();
        }
        Set<String> out = new HashSet<>();
        for (String line : lines) {
            String trimmed = line.trim();
            if (!trimmed.isEmpty() && !trimmed.startsWith("#")) {
                out.add(trimmed);
            }
        }
        return out;
    }
}

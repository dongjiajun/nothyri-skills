#!/usr/bin/env node
/**
 * Cross-platform self-verifier, ArchUnit + Java 11 compile test, Java behavioral tests, E2E suite, and junctions.
 * Usage:
 *   node tests/verify-skill.mjs [--self-test] [--check-links] [--install-links]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const MAX_SKILL_LINES = 80;
const MAX_REF_LINES = 110;
const MAX_RUNNER_LINES = 600;
const MAX_CODE_LINE_LEN = 120;

const normalizePath = (p) => String(p).replaceAll('\\', '/');
const splitLines = (raw) => (raw.length === 0 ? [] : raw.replace(/\r?\n$/, '').split(/\r?\n/));

function sameResolvedPath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function getTargetDirs(homeDir = os.homedir()) {
  const targets = [
    path.join(homeDir, '.agents', 'skills', 'engineering-guardrails'),
    path.join(homeDir, '.gemini', 'config', 'skills', 'engineering-guardrails'),
  ];
  for (const parent of [path.join(homeDir, '.claude'), path.join(homeDir, '.codex')]) {
    if (fs.existsSync(parent)) {
      targets.push(path.join(parent, 'skills', 'engineering-guardrails'));
    }
  }
  return targets;
}

export function validateOpenAiYaml(content) {
  const errors = [];
  if (!/^\s*allow_implicit_invocation:\s*false\s*$/m.test(content)) {
    errors.push('agents/openai.yaml must set `allow_implicit_invocation: false`');
  }
  return errors;
}

function resolvePythonBin() {
  for (const cand of ['python3', 'python']) {
    const res = spawnSync(cand, ['--version'], { encoding: 'utf8' });
    if (!res.error && res.status === 0) return cand;
  }
  throw new Error('Neither python3 nor python found in PATH');
}

function runSubprocess(cmd, args, cwd, label, extraEnv = null, expectZero = true) {
  const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  if (res.error) throw new Error(`${label} failed to spawn: ${res.error.message}`);
  if (expectZero && res.status !== 0) {
    throw new Error(`${label} exited ${res.status}:\n${res.stdout || ''}\n${res.stderr || ''}`);
  }
  return res;
}

function createDirLink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (process.platform === 'win32') {
    runSubprocess(
      'powershell',
      ['-NoProfile', '-Command', 'New-Item -ItemType Junction -Path $env:EG_LINK_DST -Target $env:EG_LINK_SRC | Out-Null'],
      os.tmpdir(),
      `Junction ${linkPath}`,
      { EG_LINK_DST: linkPath, EG_LINK_SRC: target },
    );
  } else {
    fs.symlinkSync(target, linkPath, 'dir');
  }
}

function removeDirLink(linkPath) {
  const st = fs.lstatSync(linkPath, { throwIfNoEntry: false });
  if (!st || !st.isSymbolicLink()) return;
  if (process.platform === 'win32') fs.rmdirSync(linkPath);
  else fs.unlinkSync(linkPath);
}

export function validateSkillFrontmatter(content) {
  const lines = splitLines(content);
  const errors = [];
  if (lines.length > MAX_SKILL_LINES) errors.push(`SKILL.md exceeds ${MAX_SKILL_LINES} lines (${lines.length})`);
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) {
    errors.push('Missing or malformed YAML frontmatter in SKILL.md');
    return errors;
  }
  const fm = fmMatch[1];
  if (!/^name:\s*engineering-guardrails\s*$/m.test(fm)) errors.push('Frontmatter must set `name: engineering-guardrails`');
  if (!/^description:\s*\S+/m.test(fm)) errors.push('Frontmatter must set non-empty `description`');
  if (!/^disable-model-invocation:\s*true\s*$/m.test(fm)) errors.push('Frontmatter must set `disable-model-invocation: true`');
  return errors;
}

export function checkMarkdownLinks(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const dir = path.dirname(filePath);
  const errors = [];
  let inFence = false;
  for (const rawLine of splitLines(raw)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const m = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
      if (!inFence && m && m[1][0] === '`' && m[2].includes(m[1])) { /* single-line */ }
      else { inFence = !inFence; continue; }
    }
    if (inFence) continue;
    const line = rawLine.replace(/`[^`\r\n]+`/g, '');
    for (const m of line.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      let s = m[1].trim();
      if (s.startsWith('<') && s.indexOf('>') > 1) s = s.slice(1, s.indexOf('>')).trim();
      else { const tm = s.match(/^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$/); if (tm) s = tm[1].trim(); }
      if (!s || /^(https?:\/\/|mailto:|#)/i.test(s)) continue;
      const clean = s.split(/[?#]/)[0].trim();
      let decoded = clean;
      try { decoded = decodeURIComponent(clean); } catch {}
      if (!fs.existsSync(path.resolve(dir, decoded))) {
        errors.push(`Broken relative link in ${normalizePath(path.relative(REPO_ROOT, filePath))}: (${m[1]})`);
      }
    }
  }
  return errors;
}

function writeJavaStubs(srcRoot) {
  const files = {
    'org/junit/jupiter/api/Test.java':
      'package org.junit.jupiter.api; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) public @interface Test {}\n',
    'org/junit/jupiter/api/Assertions.java':
      'package org.junit.jupiter.api;\npublic class Assertions {\n'
      + '  public static void assertTrue(boolean b, String m) { if (!b) throw new AssertionError(m); }\n'
      + '  public static void fail(String m) { throw new AssertionError(m); }\n}\n',
    'com/tngtech/archunit/base/DescribedPredicate.java':
      'package com.tngtech.archunit.base;\npublic abstract class DescribedPredicate<T> {\n'
      + '  protected DescribedPredicate(String desc) {}\n  public abstract boolean test(T input);\n}\n',
    'com/tngtech/archunit/core/domain/JavaAnnotation.java':
      'package com.tngtech.archunit.core.domain; import java.util.Optional;\n'
      + 'public interface JavaAnnotation<OWNER> { Optional<Object> get(String property); }\n',
    'com/tngtech/archunit/core/domain/JavaEnumConstant.java':
      'package com.tngtech.archunit.core.domain;\n'
      + 'public interface JavaEnumConstant { String name(); }\n',
    'com/tngtech/archunit/core/domain/properties/HasAnnotations.java':
      'package com.tngtech.archunit.core.domain.properties;\n'
      + 'import com.tngtech.archunit.core.domain.JavaAnnotation; import java.util.Optional;\n'
      + 'public interface HasAnnotations<SELF extends HasAnnotations<SELF>> {\n'
      + '  boolean isAnnotatedWith(String t); boolean isMetaAnnotatedWith(String t);\n'
      + '  Optional<? extends JavaAnnotation<?>> tryGetAnnotationOfType(String t);\n}\n',
    'com/tngtech/archunit/core/domain/properties/CanBeAnnotated.java':
      'package com.tngtech.archunit.core.domain.properties;\n'
      + 'public interface CanBeAnnotated extends HasAnnotations<CanBeAnnotated> {}\n',
    'com/tngtech/archunit/core/domain/JavaModifier.java':
      'package com.tngtech.archunit.core.domain;\npublic enum JavaModifier { PUBLIC, PRIVATE, STATIC, FINAL }\n',
    'com/tngtech/archunit/core/domain/JavaType.java':
      'package com.tngtech.archunit.core.domain; import java.util.Set;\n'
      + 'public interface JavaType { Set<JavaClass> getAllInvolvedRawTypes(); }\n',
    'com/tngtech/archunit/core/domain/JavaField.java':
      'package com.tngtech.archunit.core.domain; import com.tngtech.archunit.core.domain.properties.CanBeAnnotated;\n'
      + 'public interface JavaField extends CanBeAnnotated { JavaClass getRawType(); }\n',
    'com/tngtech/archunit/core/domain/JavaMethod.java':
      'package com.tngtech.archunit.core.domain; import java.util.*; import com.tngtech.archunit.core.domain.properties.CanBeAnnotated;\n'
      + 'public interface JavaMethod extends CanBeAnnotated {\n'
      + '  JavaClass getOwner(); Set<JavaModifier> getModifiers(); String getFullName(); JavaType getReturnType();\n'
      + '  List<JavaType> getParameterTypes(); Set<JavaMethodCall> getMethodCallsFromSelf();\n}\n',
    'com/tngtech/archunit/core/domain/AccessTarget.java':
      'package com.tngtech.archunit.core.domain; import java.util.Optional;\n'
      + 'public interface AccessTarget {\n'
      + '  interface MethodCallTarget { String getFullName(); Optional<JavaMethod> resolveMember(); }\n}\n',
    'com/tngtech/archunit/core/domain/JavaMethodCall.java':
      'package com.tngtech.archunit.core.domain;\npublic interface JavaMethodCall {\n'
      + '  JavaClass getOriginOwner(); JavaClass getTargetOwner(); AccessTarget.MethodCallTarget getTarget();\n}\n',
    'com/tngtech/archunit/core/domain/JavaAccess.java':
      'package com.tngtech.archunit.core.domain; import com.tngtech.archunit.base.DescribedPredicate;\n'
      + 'public interface JavaAccess<T> {\n'
      + '  final class Predicates { public static DescribedPredicate<JavaAccess<?>> targetOwner(DescribedPredicate<JavaClass> p) { return null; } }\n}\n',
    'com/tngtech/archunit/core/domain/JavaClass.java':
      'package com.tngtech.archunit.core.domain; import java.util.Set;\n'
      + 'import com.tngtech.archunit.base.DescribedPredicate; import com.tngtech.archunit.core.domain.properties.CanBeAnnotated;\n'
      + 'public interface JavaClass extends CanBeAnnotated {\n'
      + '  String getName(); String getSimpleName(); boolean isAssignableTo(String typeName);\n'
      + '  Set<JavaMethod> getMethods(); Set<JavaField> getAllFields();\n'
      + '  final class Predicates {\n'
      + '    public static DescribedPredicate<JavaClass> assignableTo(Class<?> t) { return null; }\n'
      + '    public static DescribedPredicate<JavaClass> resideInAnyPackage(String... p) { return null; }\n'
      + '  }\n}\n',
    'com/tngtech/archunit/core/domain/JavaClasses.java':
      'package com.tngtech.archunit.core.domain; public interface JavaClasses {}\n',
    'com/tngtech/archunit/core/importer/ImportOption.java':
      'package com.tngtech.archunit.core.importer;\npublic interface ImportOption { class DoNotIncludeTests implements ImportOption {} }\n',
    'com/tngtech/archunit/junit/AnalyzeClasses.java':
      'package com.tngtech.archunit.junit; import com.tngtech.archunit.core.importer.ImportOption;\n'
      + 'public @interface AnalyzeClasses { String[] packages() default {}; Class<? extends ImportOption>[] importOptions() default {}; }\n',
    'com/tngtech/archunit/junit/ArchTest.java':
      'package com.tngtech.archunit.junit; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) public @interface ArchTest {}\n',
    'com/tngtech/archunit/lang/ArchRule.java':
      'package com.tngtech.archunit.lang; import com.tngtech.archunit.core.domain.JavaClasses;\n'
      + 'public interface ArchRule { void check(JavaClasses classes); }\n',
    'com/tngtech/archunit/lang/SimpleConditionEvent.java':
      'package com.tngtech.archunit.lang;\npublic class SimpleConditionEvent {\n'
      + '  private final String message;\n'
      + '  private SimpleConditionEvent(String m) { this.message = m; }\n'
      + '  public String getMessage() { return message; }\n'
      + '  public static SimpleConditionEvent violated(Object o, String m) { return new SimpleConditionEvent(m); }\n}\n',
    'com/tngtech/archunit/lang/ConditionEvents.java':
      'package com.tngtech.archunit.lang; public interface ConditionEvents { void add(SimpleConditionEvent event); }\n',
    'com/tngtech/archunit/lang/ArchCondition.java':
      'package com.tngtech.archunit.lang;\npublic abstract class ArchCondition<T> {\n'
      + '  protected ArchCondition(String desc) {} public abstract void check(T item, ConditionEvents events);\n}\n',
    'com/tngtech/archunit/lang/syntax/ArchRuleDefinition.java':
      'package com.tngtech.archunit.lang.syntax;\n'
      + 'import com.tngtech.archunit.base.DescribedPredicate; import com.tngtech.archunit.core.domain.*;\n'
      + 'import com.tngtech.archunit.lang.*;\n'
      + 'public final class ArchRuleDefinition {\n'
      + '  public static MethodsThat methods() { return new MethodsThat(); }\n'
      + '  public static ClassesThat noClasses() { return new ClassesThat(); }\n'
      + '  public static final class MethodsThat {\n'
      + '    public MethodsConjunction that(DescribedPredicate<? super JavaMethod> p) { return new MethodsConjunction(); }\n'
      + '  }\n'
      + '  public static final class MethodsConjunction {\n'
      + '    public MethodsConjunction or() { return this; }\n'
      + '    public MethodsConjunction areDeclaredInClassesThat(DescribedPredicate<? super JavaClass> p) { return this; }\n'
      + '    public MethodsShouldConjunction should(ArchCondition<? super JavaMethod> c) { return new MethodsShouldConjunction(); }\n'
      + '  }\n'
      + '  public static final class MethodsShouldConjunction implements ArchRule {\n'
      + '    public ArchRule allowEmptyShould(boolean allow) { return this; }\n'
      + '    public void check(JavaClasses classes) {}\n'
      + '  }\n'
      + '  public static final class ClassesThat {\n'
      + '    public ClassesThat that() { return this; }\n'
      + '    public ClassesConjunction that(DescribedPredicate<? super JavaClass> p) { return new ClassesConjunction(); }\n'
      + '    public ClassesConjunction resideInAPackage(String pkg) { return new ClassesConjunction(); }\n'
      + '  }\n'
      + '  public static final class ClassesConjunction {\n'
      + '    public ClassesShouldConjunction should(ArchCondition<? super JavaClass> c) { return new ClassesShouldConjunction(); }\n'
      + '    public ClassesShould should() { return new ClassesShould(); }\n'
      + '  }\n'
      + '  public static final class ClassesShould {\n'
      + '    public ClassesShouldConjunction callMethodWhere(DescribedPredicate<JavaAccess<?>> p) { return new ClassesShouldConjunction(); }\n'
      + '  }\n'
      + '  public static final class ClassesShouldConjunction implements ArchRule {\n'
      + '    public ClassesShouldConjunction orShould() { return this; }\n'
      + '    public ClassesShouldConjunction callConstructorWhere(DescribedPredicate<JavaAccess<?>> p) { return this; }\n'
      + '    public ClassesShouldConjunction accessField(Class<?> owner, String field) { return this; }\n'
      + '    public ClassesShouldConjunction callMethod(Class<?> owner, String method) { return this; }\n'
      + '    public ArchRule allowEmptyShould(boolean allow) { return this; }\n'
      + '    public void check(JavaClasses classes) {}\n'
      + '  }\n}\n',
    'com/tngtech/archunit/library/Architectures.java':
      'package com.tngtech.archunit.library; import com.tngtech.archunit.core.domain.JavaClasses; import com.tngtech.archunit.lang.ArchRule;\n'
      + 'public final class Architectures {\n'
      + '  public static LayeredArchitecture layeredArchitecture() { return new LayeredArchitecture(); }\n'
      + '  public static final class LayeredArchitecture implements ArchRule {\n'
      + '    public LayeredArchitecture consideringAllDependencies() { return this; }\n'
      + '    public LayeredArchitecture withOptionalLayers(boolean optional) { return this; }\n'
      + '    public LayeredArchitecture layer(String name) { return this; }\n'
      + '    public LayeredArchitecture definedBy(String... pkgs) { return this; }\n'
      + '    public LayeredArchitecture whereLayer(String name) { return this; }\n'
      + '    public LayeredArchitecture mayNotBeAccessedByAnyLayer() { return this; }\n'
      + '    public LayeredArchitecture mayOnlyBeAccessedByLayers(String... layers) { return this; }\n'
      + '    public LayeredArchitecture mayNotAccessAnyLayer() { return this; }\n'
      + '    public ArchRule allowEmptyShould(boolean allow) { return this; }\n'
      + '    public void check(JavaClasses classes) {}\n'
      + '  }\n}\n',
    'com/tngtech/archunit/library/freeze/FreezingArchRule.java':
      'package com.tngtech.archunit.library.freeze; import com.tngtech.archunit.lang.ArchRule;\n'
      + 'public final class FreezingArchRule { public static ArchRule freeze(ArchRule r) { return r; } }\n',
  };
  const created = [];
  for (const [rel, body] of Object.entries(files)) {
    const dest = path.join(srcRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body, 'utf8');
    created.push(dest);
  }
  return created;
}

function checkJavaTemplates() {
  const indexTplPath = path.join(REPO_ROOT, 'assets', 'java-microservice', 'IndexGuardrailTest.java.tpl');
  const archPath = path.join(REPO_ROOT, 'assets', 'java-microservice', 'ArchitectureGuardrailTest.java.tpl');
  const repoTplPath = path.join(REPO_ROOT, 'assets', 'java-microservice', 'RepoGuardrailTest.java.tpl');

  for (const [tplPath, name] of [
    [indexTplPath, 'IndexGuardrailTest.java.tpl'],
    [archPath, 'ArchitectureGuardrailTest.java.tpl'],
    [repoTplPath, 'RepoGuardrailTest.java.tpl'],
  ]) {
    const raw = fs.readFileSync(tplPath, 'utf8');
    if (/\bimport\s+java\.net\.http\./.test(raw) || raw.includes('Files.readString(')) {
      throw new Error(`${name} imports JDK 11+ only API (breaks JDK 8 compatibility)`);
    }
    splitLines(raw).forEach((l, i) => {
      if (l.length > MAX_CODE_LINE_LEN) throw new Error(`${name}:${i + 1} exceeds ${MAX_CODE_LINE_LEN} chars (${l.length})`);
    });
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-javac-v3-'));
  try {
    const srcRoot = path.join(tmp, 'src');
    const guardDir = path.join(srcRoot, 'com', 'example', 'guardrails');
    const out8 = path.join(tmp, 'out8');
    const out11 = path.join(tmp, 'out11');
    fs.mkdirSync(guardDir, { recursive: true });
    fs.mkdirSync(out8, { recursive: true });
    fs.mkdirSync(out11, { recursive: true });
    const stubFiles = writeJavaStubs(srcRoot);

    const indexFile = path.join(guardDir, 'IndexGuardrailTest.java');
    const archFile = path.join(guardDir, 'ArchitectureGuardrailTest.java');
    const repoFile = path.join(guardDir, 'RepoGuardrailTest.java');
    const indexHarnessFile = path.join(guardDir, 'IndexGuardrailBehavioralTest.java');
    const harnessFile = path.join(guardDir, 'RepoGuardrailBehavioralTest.java');
    const archHarnessFile = path.join(guardDir, 'ArchitectureGuardrailBehavioralTest.java');
    fs.writeFileSync(indexFile, fs.readFileSync(indexTplPath, 'utf8').replaceAll('{{ROOT_PACKAGE}}', 'com.example'), 'utf8');
    fs.writeFileSync(archFile, fs.readFileSync(archPath, 'utf8').replaceAll('{{ROOT_PACKAGE}}', 'com.example'), 'utf8');
    fs.writeFileSync(repoFile, fs.readFileSync(repoTplPath, 'utf8').replaceAll('{{ROOT_PACKAGE}}', 'com.example'), 'utf8');
    fs.writeFileSync(
      indexHarnessFile,
      [
        'package com.example.guardrails;',
        'public class IndexGuardrailBehavioralTest {',
        '  public static void main(String[] args) throws Exception {',
        '    new IndexGuardrailTest().engineeringIndexMustStayValid();',
        '  }',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      harnessFile,
      [
        'package com.example.guardrails;',
        'public class RepoGuardrailBehavioralTest {',
        '  public static void main(String[] args) throws Exception {',
        '    RepoGuardrailTest t = new RepoGuardrailTest();',
        '    switch (args[0]) {',
        '      case "index": t.engineeringIndexMustStayValid(); break;',
        '      case "config": t.configFilesMustNotContainPlaintextSecrets(); break;',
        '      case "flyway": t.flywayMigrationsMustStayImmutable(); break;',
        '      default: throw new IllegalArgumentException(args[0]);',
        '    }',
        '  }',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      archHarnessFile,
      [
        'package com.example.guardrails;',
        'import com.tngtech.archunit.base.DescribedPredicate;',
        'import com.tngtech.archunit.core.domain.*;',
        'import com.tngtech.archunit.lang.*;',
        'import java.lang.reflect.Method;',
        'import java.util.*;',
        'public class ArchitectureGuardrailBehavioralTest {',
        '  static final class StubEnum implements JavaEnumConstant {',
        '    private final String name;',
        '    StubEnum(String name) { this.name = name; }',
        '    @Override public String name() { return name; }',
        '  }',
        '  static final class StubAnnotation implements JavaAnnotation<Object> {',
        '    private final Map<String, Object> attrs = new HashMap<>();',
        '    StubAnnotation with(String k, Object v) { attrs.put(k, v); return this; }',
        '    @Override public Optional<Object> get(String property) { return Optional.ofNullable(attrs.get(property)); }',
        '  }',
        '  static final class StubClass implements JavaClass {',
        '    private final String name;',
        '    private final Map<String, StubAnnotation> anns = new HashMap<>();',
        '    StubClass(String name, String... annTypes) {',
        '      this.name = name;',
        '      for (String t : annTypes) { anns.put(t, new StubAnnotation()); }',
        '    }',
        '    StubClass withAnn(String type, String attr, String enumConst) {',
        '      StubAnnotation a = new StubAnnotation();',
        '      if (attr != null) a.with(attr, new StubEnum(enumConst));',
        '      anns.put(type, a); return this;',
        '    }',
        '    @Override public String getName() { return name; }',
        '    @Override public String getSimpleName() { int i = name.lastIndexOf(\'.\'); return i >= 0 ? name.substring(i + 1) : name; }',
        '    @Override public boolean isAssignableTo(String t) { return name.equals(t); }',
        '    @Override public boolean isAnnotatedWith(String t) { return anns.containsKey(t); }',
        '    @Override public boolean isMetaAnnotatedWith(String t) { return anns.containsKey(t); }',
        '    @Override public Optional<? extends JavaAnnotation<?>> tryGetAnnotationOfType(String t) { return Optional.ofNullable(anns.get(t)); }',
        '    @Override public Set<JavaMethod> getMethods() { return Collections.emptySet(); }',
        '    @Override public Set<JavaField> getAllFields() { return Collections.emptySet(); }',
        '  }',
        '  static final class StubTarget implements AccessTarget.MethodCallTarget {',
        '    private final String fullName;',
        '    private final JavaMethod resolved;',
        '    StubTarget(String fullName, JavaMethod resolved) { this.fullName = fullName; this.resolved = resolved; }',
        '    @Override public String getFullName() { return fullName; }',
        '    @Override public Optional<JavaMethod> resolveMember() { return Optional.ofNullable(resolved); }',
        '  }',
        '  static final class StubCall implements JavaMethodCall {',
        '    private final JavaClass originOwner;',
        '    private final JavaClass targetOwner;',
        '    private final AccessTarget.MethodCallTarget target;',
        '    StubCall(JavaClass originOwner, JavaClass targetOwner, AccessTarget.MethodCallTarget target) {',
        '      this.originOwner = originOwner; this.targetOwner = targetOwner; this.target = target;',
        '    }',
        '    @Override public JavaClass getOriginOwner() { return originOwner; }',
        '    @Override public JavaClass getTargetOwner() { return targetOwner; }',
        '    @Override public AccessTarget.MethodCallTarget getTarget() { return target; }',
        '  }',
        '  static final class StubMethod implements JavaMethod {',
        '    private final StubClass owner;',
        '    private final String fullName;',
        '    private final Set<JavaMethodCall> calls = new LinkedHashSet<>();',
        '    private final Map<String, StubAnnotation> anns = new HashMap<>();',
        '    StubMethod(StubClass owner, String fullName) { this.owner = owner; this.fullName = fullName; }',
        '    StubMethod withAnn(String type) { anns.put(type, new StubAnnotation()); return this; }',
        '    StubMethod withEnumAnn(String type, String attr, String enumConst) {',
        '      anns.put(type, new StubAnnotation().with(attr, new StubEnum(enumConst))); return this;',
        '    }',
        '    void addCall(StubClass targetOwner, String targetFullName, StubMethod resolved) {',
        '      calls.add(new StubCall(owner, targetOwner, new StubTarget(targetFullName, resolved)));',
        '    }',
        '    @Override public JavaClass getOwner() { return owner; }',
        '    @Override public Set<JavaModifier> getModifiers() { return Collections.emptySet(); }',
        '    @Override public String getFullName() { return fullName; }',
        '    @Override public JavaType getReturnType() { return null; }',
        '    @Override public List<JavaType> getParameterTypes() { return Collections.emptyList(); }',
        '    @Override public Set<JavaMethodCall> getMethodCallsFromSelf() { return calls; }',
        '    @Override public boolean isAnnotatedWith(String t) { return anns.containsKey(t); }',
        '    @Override public boolean isMetaAnnotatedWith(String t) { return anns.containsKey(t); }',
        '    @Override public Optional<? extends JavaAnnotation<?>> tryGetAnnotationOfType(String t) { return Optional.ofNullable(anns.get(t)); }',
        '  }',
        '  static final class RecordingEvents implements ConditionEvents {',
        '    final List<String> messages = new ArrayList<>();',
        '    @Override public void add(SimpleConditionEvent e) { messages.add(e.getMessage()); }',
        '  }',
        '  @SuppressWarnings("unchecked")',
        '  private static ArchCondition<JavaMethod> loadCondition() throws Exception {',
        '    Method m = ArchitectureGuardrailTest.class.getDeclaredMethod("notCallRemoteClients");',
        '    m.setAccessible(true);',
        '    return (ArchCondition<JavaMethod>) m.invoke(null);',
        '  }',
        '  @SuppressWarnings("unchecked")',
        '  private static DescribedPredicate<JavaMethod> loadTxPredicate() throws Exception {',
        '    Method m = ArchitectureGuardrailTest.class.getDeclaredMethod("haveActiveTransaction");',
        '    m.setAccessible(true);',
        '    return (DescribedPredicate<JavaMethod>) m.invoke(null);',
        '  }',
        '  private static List<String> evaluate(ArchCondition<JavaMethod> cond, StubMethod root) {',
        '    RecordingEvents ev = new RecordingEvents();',
        '    cond.check(root, ev);',
        '    return ev.messages;',
        '  }',
        '  public static void main(String[] args) throws Exception {',
        '    ArchCondition<JavaMethod> cond = loadCondition();',
        '    DescribedPredicate<JavaMethod> txPred = loadTxPredicate();',
        '    final String SPRING_TX = "org.springframework.transaction.annotation.Transactional";',
        '    final String JAKARTA_TX = "jakarta.transaction.Transactional";',
        '    final String GET_EXCHANGE = "org.springframework.web.service.annotation.GetExchange";',
        '    StubClass svc = new StubClass("com.example.service.OrderService");',
        '    StubClass txSvc = new StubClass("com.example.service.TxOrderService", SPRING_TX);',
        '    StubClass nsTxSvc = new StubClass("com.example.service.NsOrderService").withAnn(SPRING_TX, "propagation", "NOT_SUPPORTED");',
        '    StubClass jTxSvc = new StubClass("com.example.service.JTxOrderService", JAKARTA_TX);',
        '    StubClass helper = new StubClass("com.example.Helper");',
        '    StubClass h1 = new StubClass("com.example.H1");',
        '    StubClass h2 = new StubClass("com.example.H2");',
        '    StubClass h3 = new StubClass("com.example.H3");',
        '    StubClass feign = new StubClass("com.example.client.PayClient", "org.springframework.cloud.openfeign.FeignClient");',
        '    StubClass rest = new StubClass("org.springframework.web.client.RestTemplate");',
        '    StubClass httpIface = new StubClass("com.example.client.CatalogHttpClient");',
        '    // 0. @Transactional(NOT_SUPPORTED / NEVER) exemption + method-level override on @Transactional class',
        '    StubMethod mPlainOnTxClass = new StubMethod(txSvc, "com.example.service.TxOrderService.save()");',
        '    if (!txPred.test(mPlainOnTxClass)) throw new AssertionError("Expected active tx on @Transactional class method");',
        '    StubMethod mNotSupStandalone = new StubMethod(svc, "com.example.service.OrderService.read()").withEnumAnn(SPRING_TX, "propagation", "NOT_SUPPORTED");',
        '    if (txPred.test(mNotSupStandalone)) throw new AssertionError("Expected NOT_SUPPORTED method to be exempt");',
        '    StubMethod mNotSupOverride = new StubMethod(txSvc, "com.example.service.TxOrderService.readOnlyNoTx()").withEnumAnn(SPRING_TX, "propagation", "NOT_SUPPORTED");',
        '    if (txPred.test(mNotSupOverride)) throw new AssertionError("Expected method-level NOT_SUPPORTED to override @Transactional class");',
        '    StubMethod mReqOverride = new StubMethod(nsTxSvc, "com.example.service.NsOrderService.write()").withEnumAnn(SPRING_TX, "propagation", "REQUIRED");',
        '    if (!txPred.test(mReqOverride)) throw new AssertionError("Expected method-level REQUIRED to override NOT_SUPPORTED class");',
        '    StubMethod mJakartaNever = new StubMethod(jTxSvc, "com.example.service.JTxOrderService.skip()").withEnumAnn(JAKARTA_TX, "value", "NEVER");',
        '    if (txPred.test(mJakartaNever)) throw new AssertionError("Expected Jakarta TxType.NEVER to override @Transactional class");',
        '    // 0b. Method-level @GetExchange detection on unannotated interface/client',
        '    StubMethod getExchangeTarget = new StubMethod(httpIface, "com.example.client.CatalogHttpClient.find()").withAnn(GET_EXCHANGE);',
        '    StubMethod localTarget = new StubMethod(httpIface, "com.example.client.CatalogHttpClient.localOnly()");',
        '    StubMethod txGetEx = new StubMethod(svc, "com.example.service.OrderService.loadCatalog()");',
        '    txGetEx.addCall(httpIface, getExchangeTarget.getFullName(), getExchangeTarget);',
        '    List<String> rEx = evaluate(cond, txGetEx);',
        '    if (rEx.size() != 1 || !rEx.get(0).contains("CatalogHttpClient.find()")) throw new AssertionError("Method-level @GetExchange check failed: " + rEx);',
        '    StubMethod txLocalIface = new StubMethod(svc, "com.example.service.OrderService.localIface()");',
        '    txLocalIface.addCall(httpIface, localTarget.getFullName(), localTarget);',
        '    if (!evaluate(cond, txLocalIface).isEmpty()) throw new AssertionError("Plain method on unannotated interface should not trigger");',
        '    // 1. 1-hop direct Feign and RestTemplate calls -> violated',
        '    StubMethod txFeign = new StubMethod(svc, "com.example.service.OrderService.pay()");',
        '    txFeign.addCall(feign, "com.example.client.PayClient.charge()", null);',
        '    List<String> r1a = evaluate(cond, txFeign);',
        '    if (r1a.size() != 1 || !r1a.get(0).contains("->") || !r1a.get(0).contains("PayClient.charge()")) {',
        '      throw new AssertionError("1-hop Feign check failed: " + r1a);',
        '    }',
        '    StubMethod txRest = new StubMethod(svc, "com.example.service.OrderService.fetch()");',
        '    txRest.addCall(rest, "org.springframework.web.client.RestTemplate.getForObject()", null);',
        '    List<String> r1b = evaluate(cond, txRest);',
        '    if (r1b.size() != 1 || !r1b.get(0).contains("->") || !r1b.get(0).contains("RestTemplate.getForObject()")) {',
        '      throw new AssertionError("1-hop RestTemplate check failed: " + r1b);',
        '    }',
        '    // 2. 2-hop call (@Transactional -> com.example.Helper.call() -> RestTemplate) -> violated with chain',
        '    StubMethod helperCall = new StubMethod(helper, "com.example.Helper.call()");',
        '    helperCall.addCall(rest, "org.springframework.web.client.RestTemplate.exchange()", null);',
        '    StubMethod tx2 = new StubMethod(svc, "com.example.service.OrderService.create()");',
        '    tx2.addCall(helper, helperCall.getFullName(), helperCall);',
        '    List<String> r2 = evaluate(cond, tx2);',
        '    if (r2.size() != 1 || !r2.get(0).contains("com.example.Helper.call() -> org.springframework.web.client.RestTemplate.exchange()")) {',
        '      throw new AssertionError("2-hop chain check failed: " + r2);',
        '    }',
        '    // 3. 3-hop call (boundary of MAX_REMOTE_CALL_DEPTH = 3) -> violated',
        '    StubMethod h2m = new StubMethod(h2, "com.example.H2.step()");',
        '    h2m.addCall(rest, "org.springframework.web.client.RestTemplate.get()", null);',
        '    StubMethod h1m = new StubMethod(h1, "com.example.H1.step()");',
        '    h1m.addCall(h2, h2m.getFullName(), h2m);',
        '    StubMethod tx3 = new StubMethod(svc, "com.example.service.OrderService.threeHop()");',
        '    tx3.addCall(h1, h1m.getFullName(), h1m);',
        '    List<String> r3 = evaluate(cond, tx3);',
        '    if (r3.size() != 1 || !r3.get(0).contains("->")) {',
        '      throw new AssertionError("3-hop boundary check failed: " + r3);',
        '    }',
        '    // 4. Cyclic call (A -> B -> A, no remote client) -> terminates cleanly with 0 violations',
        '    StubMethod cycA = new StubMethod(h1, "com.example.H1.cycleA()");',
        '    StubMethod cycB = new StubMethod(h2, "com.example.H2.cycleB()");',
        '    cycA.addCall(h2, cycB.getFullName(), cycB);',
        '    cycB.addCall(h1, cycA.getFullName(), cycA);',
        '    List<String> rCyc = evaluate(cond, cycA);',
        '    if (!rCyc.isEmpty()) {',
        '      throw new AssertionError("Cycle check expected 0 violations, got: " + rCyc);',
        '    }',
        '    // 5. 4-hop call (> MAX_REMOTE_CALL_DEPTH = 3) -> terminates cleanly with 0 violations',
        '    StubMethod h3m4 = new StubMethod(h3, "com.example.H3.step()");',
        '    h3m4.addCall(rest, "org.springframework.web.client.RestTemplate.get()", null);',
        '    StubMethod h2m4 = new StubMethod(h2, "com.example.H2.deep()");',
        '    h2m4.addCall(h3, h3m4.getFullName(), h3m4);',
        '    StubMethod h1m4 = new StubMethod(h1, "com.example.H1.deep()");',
        '    h1m4.addCall(h2, h2m4.getFullName(), h2m4);',
        '    StubMethod tx4 = new StubMethod(svc, "com.example.service.OrderService.fourHop()");',
        '    tx4.addCall(h1, h1m4.getFullName(), h1m4);',
        '    List<String> r4 = evaluate(cond, tx4);',
        '    if (!r4.isEmpty()) {',
        '      throw new AssertionError("4-hop call (> MAX_REMOTE_CALL_DEPTH=3) expected 0 violations, got: " + r4);',
        '    }',
        '  }',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );

    const allJava = [...stubFiles, indexFile, archFile, repoFile, indexHarnessFile, harnessFile, archHarnessFile];
    runSubprocess(
      'javac',
      ['--release', '8', '-Xlint:all,-options', '-Werror', '-encoding', 'UTF-8', '-d', out8, ...allJava],
      tmp,
      'javac --release 8 (all 3 Java templates)',
    );
    console.log('[PASS] All 3 Java templates compiled cleanly (--release 8 -Xlint:all,-options -Werror)');

    runSubprocess(
      'javac',
      ['--release', '11', '-Xlint:all', '-Werror', '-encoding', 'UTF-8', '-d', out11, ...allJava],
      tmp,
      'javac --release 11 (all 3 Java templates)',
    );
    console.log('[PASS] All 3 Java templates compiled cleanly (--release 11 -Xlint:all -Werror)');

    runSubprocess('java', ['-cp', out11, 'com.example.guardrails.ArchitectureGuardrailBehavioralTest'], tmp, 'java ArchitectureGuardrailBehavioralTest');
    console.log('[PASS] ArchitectureGuardrailTest behavioral suite (@Transactional NOT_SUPPORTED/NEVER, @GetExchange, 1/2/3/4-hop, cycles)');

    runJavaBehavioralSuite(tmp, out11);
    console.log('[PASS] RepoGuardrailTest + IndexGuardrailTest behavioral suite verified');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runJavaBehavioralSuite(sandbox, outDir) {
  const runCase = (repoDir, mode, expectPass) => {
    const cls = mode === 'lite-index'
      ? 'com.example.guardrails.IndexGuardrailBehavioralTest'
      : 'com.example.guardrails.RepoGuardrailBehavioralTest';
    const args = mode === 'lite-index' ? ['-cp', outDir, cls] : ['-cp', outDir, cls, mode];
    const res = runSubprocess('java', args, repoDir, `java ${mode}`, null, false);
    if (expectPass && res.status !== 0) throw new Error(`Expected PASS for ${mode} in ${repoDir}:\n${res.stderr}`);
    if (!expectPass && res.status === 0) throw new Error(`Expected FAIL for ${mode} in ${repoDir}`);
    return `${res.stdout || ''}\n${res.stderr || ''}`;
  };

  // Scenario A: valid multi-module repo (camelCase headerToken, non-UTF-8 .properties, YAML --- reset & | block, multi-dialect Flyway, safe SQL literal)
  const validRepo = path.join(sandbox, 'java-valid');
  fs.mkdirSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'mysql'), { recursive: true });
  fs.mkdirSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'postgresql'), { recursive: true });
  fs.mkdirSync(path.join(validRepo, 'src', 'test', 'resources'), { recursive: true });
  fs.writeFileSync(path.join(validRepo, 'pom.xml'), '<project/>\n', 'utf8');
  fs.writeFileSync(path.join(validRepo, 'src', 'test', 'resources', 'doc.md'), '# Doc\n', 'utf8');
  fs.writeFileSync(path.join(validRepo, 'src', 'test', 'resources', 'a.txt'), 'ok\n', 'utf8');
  fs.writeFileSync(
    path.join(validRepo, 'src', 'test', 'resources', 'engineering-index.md'),
    '# Index\n[![b](a.txt)](./doc.md) `<!-- GUARDRAIL: typo=1 -->`\n<!-- GUARDRAIL: golden-path=src/test/resources/a.txt -->\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'application.yml'),
    [
      'auth:',
      '  enable-token: false',
      '  max-token: 100',
      '  header-token: X-Auth-Token',
      '  headerToken: X-Camel-Token',
      '  token-header: X-Auth-Token',
      '  secret: ENC(abcdef)',
      '  cipher-secret: "{cipher}deadbeef"',
      '  header: Bearer ${AUTH_TOKEN} # runtime',
      'jwt:',
      '  secret-type: HS256',
      'notes: |',
      '  password: prose_inside_block_scalar',
      'spring:',
      '  datasource:',
      '    password: ${DB_PASSWORD:} # env var',
      '    password-encoder: bcrypt',
      '  secret:',
      '---',
      'description:',
      '  value: plainTextAfterDocReset',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'application-latin1.properties'),
    Buffer.concat([Buffer.from([0x23, 0x20, 0xFF, 0xFE, 0x0A]), Buffer.from('app.name=demo\n', 'utf8')]),
  );
  fs.writeFileSync(
    path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'application-dev.yml'),
    'spring:\n  datasource:\n    password: dev_only_password\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(validRepo, 'src', 'test', 'resources', 'guardrails-config-allowlist.txt'),
    'module-a/src/main/resources/application-dev.yml|spring.datasource.password\n',
    'utf8',
  );
  const v1SqlLf = '-- drop table safe_comment;\nCREATE TABLE t (id INT);\n';
  const v1SqlCrlf = v1SqlLf.replaceAll('\n', '\r\n');
  const sha = crypto.createHash('sha256').update(v1SqlLf, 'utf8').digest('hex');
  fs.writeFileSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'V1__init.sql'), v1SqlCrlf, 'utf8');
  fs.writeFileSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'mysql', 'V1__init.sql'), 'CREATE TABLE m (id INT);\n', 'utf8');
  fs.writeFileSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'postgresql', 'V1__init.sql'), 'CREATE TABLE p (id INT);\n', 'utf8');
  fs.writeFileSync(
    path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'V2__safe_literal.sql'),
    "INSERT INTO notes(msg) VALUES ('Never run DROP TABLE');\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(validRepo, 'src', 'test', 'resources', 'guardrails-migration-checksums.txt'),
    `module-a/src/main/resources/db/migration/V1__init.sql=${sha}\n`,
    'utf8',
  );
  runCase(validRepo, 'index', true);
  runCase(validRepo, 'lite-index', true);
  runCase(validRepo, 'config', true);
  runCase(validRepo, 'flyway', true);

  // Scenario B: config plaintext + numeric password + oauth.provider-secret + JDBC ?password= + flow [{password:...}] + allowlist scope check
  fs.appendFileSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'application-dev.yml'), '  redis:\n    password: redis_leak_val\n', 'utf8');
  const allowScopeOut = runCase(validRepo, 'config', false);
  if (allowScopeOut.includes('redis_leak_val') || !allowScopeOut.includes('spring.redis.password')) {
    throw new Error(`Allowlist scope or redaction broken: ${allowScopeOut}`);
  }
  const secretRepo = path.join(sandbox, 'java-secrets');
  fs.mkdirSync(path.join(secretRepo, 'src', 'main', 'resources'), { recursive: true });
  fs.writeFileSync(path.join(secretRepo, 'pom.xml'), '<project/>\n', 'utf8');
  fs.writeFileSync(
    path.join(secretRepo, 'src', 'main', 'resources', 'application.yml'),
    [
      'spring:',
      '  datasource:',
      '    url: jdbc:mysql://u:urlSecret99@host/db',
      '  jdbc:',
      '    url: jdbc:postgresql://host/db?user=app&password=jdbcQuerySecret99',
      '  token: ${A}:midPlain99:${B}',
      '  fb-secret: ${P:fallbackSecret99}',
      'jwt:',
      '  secret-key: hardcodeSecret99',
      'auth:',
      '  token-url: https://u:urlLeak99@host/token',
      'oauth:',
      '  provider-secret: oauthProvSec99',
      'numeric:',
      '  password: 123456',
      'datasource: { password: flowSecret99 }',
      'clients: [{ name: c1, password: flowListSecret99 }]',
    ].join('\n') + '\n',
    'utf8',
  );
  const secOut = runCase(secretRepo, 'config', false);
  for (const leaked of ['urlSecret99', 'jdbcQuerySecret99', 'midPlain99', 'fallbackSecret99', 'hardcodeSecret99', 'urlLeak99', 'oauthProvSec99', '123456', 'flowSecret99', 'flowListSecret99']) {
    if (secOut.includes(leaked)) throw new Error(`Java config check leaked secret: ${leaked}`);
  }
  for (const expectedKey of [
    'spring.datasource.url',
    'spring.jdbc.url',
    'spring.token',
    'spring.fb-secret',
    'jwt.secret-key',
    'auth.token-url',
    'oauth.provider-secret',
    'numeric.password',
    'datasource.password',
    'clients.password',
  ]) {
    if (!secOut.includes(expectedKey)) throw new Error(`Java config check missed expected key '${expectedKey}': ${secOut}`);
  }

  // Scenario C: SQL 'a -- b'; DROP TABLE, V01 vs V1 duplicate, modified archived migration, and empty index (both RepoGuardrailTest & IndexGuardrailTest)
  const v3Sql = path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'V3__drop_after_str.sql');
  fs.writeFileSync(v3Sql, "SELECT 'a -- b'; DROP TABLE users;\n", 'utf8');
  runCase(validRepo, 'flyway', false);
  fs.unlinkSync(v3Sql);

  const v01Sql = path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'V01__dup.sql');
  fs.writeFileSync(v01Sql, 'CREATE TABLE d (id INT);\n', 'utf8');
  runCase(validRepo, 'flyway', false);
  fs.unlinkSync(v01Sql);

  fs.appendFileSync(path.join(validRepo, 'module-a', 'src', 'main', 'resources', 'db', 'migration', 'V1__init.sql'), '-- tampered\n', 'utf8');
  runCase(validRepo, 'flyway', false);
  fs.writeFileSync(path.join(validRepo, 'src', 'test', 'resources', 'engineering-index.md'), '# Empty Index\n', 'utf8');
  runCase(validRepo, 'index', false);
  runCase(validRepo, 'lite-index', false);
}

async function verifyE2ERegressions(pyBin) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-v3-e2e-'));
  const extLink = path.join(sandbox, 'monorepo with spaces', 'subpkg', 'docs', 'ext');
  const escIdxLink = path.join(sandbox, 'monorepo with spaces', 'subpkg', 'docs', 'ai-context');
  try {
    // 0. Python 3.8 compatibility check (no write_text(..., newline=) & AST feature_version=(3, 8))
    const pyCommonDir = path.join(REPO_ROOT, 'assets', 'common');
    for (const f of fs.readdirSync(pyCommonDir).filter((n) => n.endsWith('.py'))) {
      const pySrc = fs.readFileSync(path.join(pyCommonDir, f), 'utf8');
      if (/\.write_text\([^)]*newline\s*=/.test(pySrc)) {
        throw new Error(`${f} uses Path.write_text(..., newline=...) which breaks Python < 3.10`);
      }
    }
    runSubprocess(
      pyBin,
      [
        '-B',
        '-c',
        'import ast, pathlib, sys; [ast.parse(p.read_text(encoding="utf-8"), filename=str(p), feature_version=(3, 8)) for p in sorted(pathlib.Path(sys.argv[1]).glob("*.py"))]',
        pyCommonDir,
      ],
      pyCommonDir,
      'PY 3.8 AST parse check',
    );

    // 0b. ReDoS (<1000ms) & secret redaction checks (Google, Stripe, URL @, SIGNING_KEY, escaped JSON)
    const { redactSecrets } = await import(pathToFileURL(path.join(pyCommonDir, 'check-runner.mjs')).href);
    const ggTest = 'AIza' + 'Sy' + '2'.repeat(33);
    const stTest = 'sk' + '_live_' + '1'.repeat(24);
    const redSamples = [
      `g=${ggTest}`,
      `s=${stTest}`,
      'u=postgres://user:p@ssw0rd@db.host.internal/app',
      'SIGNING_KEY=mySignKey99',
      '{"password":"abc\\"def99","ok":1}',
    ].join('\n');
    const jsRed = redactSecrets(redSamples);
    for (const leak of [ggTest, stTest, 'p@ssw0rd', 'mySignKey99', 'def99']) {
      if (jsRed.includes(leak)) throw new Error(`JS redactSecrets leaked: ${leak}`);
    }
    if (!jsRed.includes('@db.host.internal/app')) throw new Error('JS redactSecrets corrupted URL host');
    for (const payload of [`${'a'.repeat(50000)}password="unclosed`, `Bearer ${'a'.repeat(50000)}`, `https://u:${'a'.repeat(50000)}`]) {
      const t0 = Date.now();
      redactSecrets(payload);
      const dt = Date.now() - t0;
      if (dt >= 1000) throw new Error(`JS redactSecrets ReDoS guard exceeded 1000ms (${dt}ms)`);
    }
    runSubprocess(
      pyBin,
      [
        '-B',
        '-c',
        [
          'import time; from check_runner import redact_secrets',
          'gg = "AIza" + "Sy" + "2" * 33; st = "sk" + "_live_" + "1" * 24',
          's = "\\n".join([f"g={gg}", f"s={st}", "u=postgres://user:p@ssw0rd@db.host.internal/app", "SIGNING_KEY=mySignKey99", "{\\"password\\":\\"abc\\\\\\"def99\\",\\"ok\\":1}"])',
          'r = redact_secrets(s)',
          'for leak in (gg, st, "p@ssw0rd", "mySignKey99", "def99"): assert leak not in r, leak',
          'assert "@db.host.internal/app" in r',
          'for p in ("a" * 50000 + "password=\\"unclosed", "Bearer " + "a" * 50000, "https://u:" + "a" * 50000):',
          '  t0 = time.monotonic(); redact_secrets(p); assert (time.monotonic() - t0) < 1.0',
        ].join('\n'),
      ],
      pyCommonDir,
      'PY redact_secrets & ReDoS guard',
    );
    const repo = path.join(sandbox, 'monorepo with spaces');
    const outside = path.join(sandbox, 'outside');
    const guardrails = path.join(repo, 'subpkg', 'scripts', 'guardrails');
    const checks = path.join(guardrails, 'checks');
    const subCwd = path.join(repo, 'subpkg', 'nested');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'subpkg', 'docs', 'ai-context'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'subpkg', 'config'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'subpkg', 'src'), { recursive: true });
    fs.mkdirSync(checks, { recursive: true });
    fs.mkdirSync(subCwd, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(outside, 'engineering-index.md'), '# Outside\n[S](secret.txt)\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'specs', 'openapi.yaml'), 'openapi: 3.1.0\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'subpkg', 'config', 'app.yml'), 'app:\n  port: ${APP_PORT}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'subpkg', 'src', 'file(1).md'), '# Paren\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'subpkg', 'src', 'app.bin'), Buffer.from([0x80, 0xff, 0x20, 0x6f, 0x6b]));
    fs.writeFileSync(path.join(repo, 'subpkg', 'src', 'server.ts'), 'export const p = process.env.APP_PORT;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'subpkg', '.env.example'), 'APP_PORT=3000\n', 'utf8');

    for (const [src, dst] of [
      ['assets/common/check-runner.mjs', path.join(guardrails, 'check-runner.mjs')],
      ['assets/common/check-index-sync.mjs', path.join(checks, 'check-index-sync.mjs')],
      ['assets/common/check-env-parity.mjs', path.join(checks, 'check-env-parity.mjs')],
      ['assets/common/check_runner.py', path.join(guardrails, 'check_runner.py')],
      ['assets/common/check_index_sync.py', path.join(checks, 'check_index_sync.py')],
      ['assets/common/check_config_and_migrations.py', path.join(checks, 'check_config_and_migrations.py')],
    ]) {
      fs.copyFileSync(path.join(REPO_ROOT, src), dst);
    }

    const idx = path.join(repo, 'subpkg', 'docs', 'ai-context', 'engineering-index.md');
    fs.writeFileSync(
      idx,
      ['# Index', '[RootSpec](../../../specs/openapi.yaml)', '[Paren](../../src/file(1).md)', '<!-- GUARDRAIL: golden-path=subpkg/src/app.bin -->', '```md', '[Single](README.md) ```inline```', '```'].join('\n') + '\n',
      'utf8',
    );

    // 1. Standalone --self-test & child flag rejection (exit 2)
    runSubprocess(process.execPath, [path.join(checks, 'check-index-sync.mjs'), '--self-test'], subCwd, 'JS index --self-test');
    runSubprocess(process.execPath, [path.join(checks, 'check-env-parity.mjs'), '--self-test'], subCwd, 'JS env --self-test');
    runSubprocess(pyBin, ['-B', path.join(checks, 'check_index_sync.py'), '--self-test'], subCwd, 'PY index --self-test');
    runSubprocess(pyBin, ['-B', path.join(checks, 'check_config_and_migrations.py'), '--self-test'], subCwd, 'PY config/mig --self-test');
    for (const [cmd, args, label] of [
      [process.execPath, [path.join(checks, 'check-index-sync.mjs'), '--only', 'x'], 'JS index --only reject'],
      [process.execPath, [path.join(checks, 'check-env-parity.mjs'), '--checks-dir', '.'], 'JS env --checks-dir reject'],
      [pyBin, ['-B', path.join(checks, 'check_index_sync.py'), '--only', 'x'], 'PY index --only reject'],
      [pyBin, ['-B', path.join(checks, 'check_config_and_migrations.py'), '--only', 'x'], 'PY config/mig --only reject'],
    ]) {
      if (runSubprocess(cmd, args, subCwd, label, null, false).status !== 2) throw new Error(`${label} did not exit 2`);
    }

    // 2. Monorepo pass + --prune-resolved across stateful & stateless checks
    runSubprocess(process.execPath, [path.join(guardrails, 'check-runner.mjs'), '--prune-resolved'], subCwd, 'JS runner --prune-resolved');
    runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py')], subCwd, 'PY runner pass');
    runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py'), '--prune-resolved'], subCwd, 'PY runner --prune-resolved');

    // 3. Windows drive-letter casing parity check
    if (process.platform === 'win32') {
      const runnerAbs = path.join(guardrails, 'check-runner.mjs');
      const flipped = `${runnerAbs[0] === runnerAbs[0].toLowerCase() ? runnerAbs[0].toUpperCase() : runnerAbs[0].toLowerCase()}${runnerAbs.slice(1)}`;
      const winRes = runSubprocess(process.execPath, [flipped], subCwd, 'Win drive casing');
      if (!winRes.stdout.includes('[PASS]')) throw new Error('Inverted drive letter casing skipped main()');
    }

    // 4. Docker / no-.git fallback pass (subpkg becomes projectRoot)
    fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
    fs.writeFileSync(idx, '# Index\n[Paren](../../src/file(1).md)\n<!-- GUARDRAIL: golden-path=src/app.bin -->\n', 'utf8');
    runSubprocess(process.execPath, [path.join(guardrails, 'check-runner.mjs')], subCwd, 'JS no-.git container pass');
    runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py')], subCwd, 'PY no-.git container pass');

    // 5. 0 checks matched exits 2; empty index exits 1
    if (runSubprocess(process.execPath, [path.join(guardrails, 'check-runner.mjs'), '--only', 'nope'], subCwd, 'JS 0-match', null, false).status !== 2) throw new Error('JS 0-match != 2');
    if (runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py'), '--only', 'nope'], subCwd, 'PY 0-match', null, false).status !== 2) throw new Error('PY 0-match != 2');
    fs.writeFileSync(idx, '# Empty\n', 'utf8');
    if (runSubprocess(process.execPath, [path.join(guardrails, 'check-runner.mjs'), '--only', 'index'], subCwd, 'JS empty idx', null, false).status !== 1) throw new Error('JS empty index != 1');
    if (runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py')], subCwd, 'PY empty idx', null, false).status !== 1) throw new Error('PY empty index != 1');

    // 6. Junction escape on target link AND index directory itself
    fs.writeFileSync(idx, '# Index\n[Paren](../../src/file(1).md)\n[Escape](../ext/secret.txt)\n', 'utf8');
    createDirLink(outside, extLink);
    if (runSubprocess(process.execPath, [path.join(guardrails, 'check-runner.mjs'), '--only', 'index'], subCwd, 'JS link esc', null, false).status !== 1) throw new Error('JS link escape missed');
    if (runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py')], subCwd, 'PY link esc', null, false).status !== 1) throw new Error('PY link escape missed');
    removeDirLink(extLink);
    fs.rmSync(escIdxLink, { recursive: true, force: true });
    createDirLink(outside, escIdxLink);
    if (runSubprocess(process.execPath, [path.join(guardrails, 'check-runner.mjs'), '--only', 'index'], subCwd, 'JS idx esc', null, false).status !== 1) throw new Error('JS index escape missed');
    if (runSubprocess(pyBin, ['-B', path.join(guardrails, 'check_runner.py')], subCwd, 'PY idx esc', null, false).status !== 1) throw new Error('PY index escape missed');

    // 7. Real git init monorepo scenario: .gitignore-aware .env* & apps/web/.env.example + apps/web/app/page.tsx
    const gitMono = path.join(sandbox, 'git-monorepo');
    const gitGuard = path.join(gitMono, 'scripts', 'guardrails');
    const gitChecks = path.join(gitGuard, 'checks');
    fs.mkdirSync(gitChecks, { recursive: true });
    fs.mkdirSync(path.join(gitMono, 'apps', 'web', 'app'), { recursive: true });
    runSubprocess('git', ['init'], gitMono, 'git init monorepo');
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-runner.mjs'), path.join(gitGuard, 'check-runner.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-env-parity.mjs'), path.join(gitChecks, 'check-env-parity.mjs'));
    fs.writeFileSync(path.join(gitMono, '.gitignore'), '.env.local\n', 'utf8');
    fs.writeFileSync(path.join(gitMono, '.env.example'), 'ROOT_SHARED=https://api.example.com\n', 'utf8');
    fs.writeFileSync(path.join(gitMono, '.env.local'), 'LOCAL_SECRET=ignoredLocalSecret99\n', 'utf8');
    fs.writeFileSync(path.join(gitMono, 'apps', 'web', '.env.example'), 'WEB_PUBLIC=web\n', 'utf8');
    fs.writeFileSync(
      path.join(gitMono, 'apps', 'web', 'app', 'page.tsx'),
      'export const v = process.env.ROOT_SHARED + process.env.WEB_PUBLIC;\n',
      'utf8',
    );
    runSubprocess(process.execPath, [path.join(gitGuard, 'check-runner.mjs')], gitMono, 'JS git-monorepo pass');

    fs.writeFileSync(path.join(gitMono, '.env.staging'), 'STAGING_TOKEN=stagingLeak99\n', 'utf8');
    fs.writeFileSync(
      path.join(gitMono, 'apps', 'web', 'app', 'page.tsx'),
      'export const v = process.env.ROOT_SHARED + process.env.WEB_PUBLIC + process.env.MISSING_WEB_VAR;\n',
      'utf8',
    );
    const gitMonoFail = runSubprocess(process.execPath, [path.join(gitGuard, 'check-runner.mjs')], gitMono, 'JS git-monorepo fail', null, false);
    if (gitMonoFail.status !== 1) throw new Error(`Expected exit 1 on git-monorepo violation, got ${gitMonoFail.status}`);
    const gitMonoOut = `${gitMonoFail.stdout || ''}\n${gitMonoFail.stderr || ''}`;
    if (!gitMonoOut.includes('.env.staging') || !gitMonoOut.includes('MISSING_WEB_VAR')) {
      throw new Error(`git-monorepo missed .env.staging or MISSING_WEB_VAR:\n${gitMonoOut}`);
    }
    if (gitMonoOut.includes('.env.local') || gitMonoOut.includes('stagingLeak99') || gitMonoOut.includes('ignoredLocalSecret99')) {
      throw new Error(`git-monorepo failed gitignore skip or leaked secret:\n${gitMonoOut}`);
    }

    // 8. Node root-only monorepo apps/web/app + comment/test-file skip + process.env['KEY'] + 0 checked exit 2
    const rootOnlyMono = path.join(sandbox, 'node-root-only');
    const roGuard = path.join(rootOnlyMono, 'scripts', 'guardrails');
    const roChecks = path.join(roGuard, 'checks');
    fs.mkdirSync(roChecks, { recursive: true });
    fs.mkdirSync(path.join(rootOnlyMono, 'apps', 'web', 'app'), { recursive: true });
    runSubprocess('git', ['init'], rootOnlyMono, 'git init root-only mono');
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-runner.mjs'), path.join(roGuard, 'check-runner.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-env-parity.mjs'), path.join(roChecks, 'check-env-parity.mjs'));
    fs.writeFileSync(path.join(rootOnlyMono, '.env.example'), 'ROOT_SHARED=ok\nBRACKET_OK=1\n', 'utf8');
    fs.writeFileSync(
      path.join(rootOnlyMono, 'apps', 'web', 'app', 'page.tsx'),
      "// process.env.COMMENT_SKIP\n/* process.env.BLOCK_SKIP */\nexport const v = process.env.ROOT_SHARED + process.env['BRACKET_OK'];\n",
      'utf8',
    );
    fs.writeFileSync(path.join(rootOnlyMono, 'apps', 'web', 'app', 'page.test.tsx'), 'export const t = process.env.TEST_FILE_SKIP;\n', 'utf8');
    runSubprocess(process.execPath, [path.join(roGuard, 'check-runner.mjs')], rootOnlyMono, 'JS root-only monorepo pass');
    fs.appendFileSync(path.join(rootOnlyMono, 'apps', 'web', 'app', 'page.tsx'), "export const bad = process.env['MISSING_BRACKET_VAR'];\n", 'utf8');
    const roFail = runSubprocess(process.execPath, [path.join(roGuard, 'check-runner.mjs')], rootOnlyMono, 'JS root-only bracket fail', null, false);
    if (roFail.status !== 1 || !`${roFail.stdout}${roFail.stderr}`.includes('MISSING_BRACKET_VAR')) {
      throw new Error(`Expected exit 1 with MISSING_BRACKET_VAR, got ${roFail.status}: ${roFail.stdout}`);
    }
    const emptyNode = path.join(sandbox, 'node-empty');
    fs.mkdirSync(path.join(emptyNode, 'scripts', 'guardrails', 'checks'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-runner.mjs'), path.join(emptyNode, 'scripts', 'guardrails', 'check-runner.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-env-parity.mjs'), path.join(emptyNode, 'scripts', 'guardrails', 'checks', 'check-env-parity.mjs'));
    if (runSubprocess(process.execPath, [path.join(emptyNode, 'scripts', 'guardrails', 'check-runner.mjs')], emptyNode, 'JS 0-checked exit 2', null, false).status !== 2) {
      throw new Error('Node check-env-parity with 0 checked files did not exit 2');
    }

    // 9. Anchor non-collision & read-only 0444 baseline --prune-resolved no-op (Node + Python)
    const nodeCol = path.join(sandbox, 'node-collision');
    const ncGuard = path.join(nodeCol, 'scripts', 'guardrails');
    const ncChecks = path.join(ncGuard, 'checks');
    fs.mkdirSync(ncChecks, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-runner.mjs'), path.join(ncGuard, 'check-runner.mjs'));
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check-env-parity.mjs'), path.join(ncChecks, 'check-env-parity.mjs'));
    fs.writeFileSync(path.join(nodeCol, '.env'), 'DB_PASSWORD=secretAlpha99\nAPI_SECRET=secretBeta99\n', 'utf8');
    runSubprocess(process.execPath, [path.join(ncGuard, 'check-runner.mjs'), '--update-baseline'], nodeCol, 'JS anchor update-baseline');
    const jsBase = path.join(ncGuard, 'baselines', 'check-env-parity.baseline.txt');
    const jsBaseLines = splitLines(fs.readFileSync(jsBase, 'utf8'));
    if (jsBaseLines.length !== 2 || jsBaseLines[0] === jsBaseLines[1] || jsBaseLines.some((l) => l.includes('<REDACTED>'))) {
      throw new Error(`JS baseline anchor collision or redaction: ${JSON.stringify(jsBaseLines)}`);
    }
    fs.chmodSync(jsBase, 0o444);
    try {
      runSubprocess(process.execPath, [path.join(ncGuard, 'check-runner.mjs'), '--prune-resolved'], nodeCol, 'JS 0444 baseline prune no-op');
    } finally {
      fs.chmodSync(jsBase, 0o644);
    }
    fs.writeFileSync(path.join(nodeCol, '.env'), 'DB_PASSWORD=secretAlpha99\nJWT_TOKEN=secretGamma99\n', 'utf8');
    if (runSubprocess(process.execPath, [path.join(ncGuard, 'check-runner.mjs')], nodeCol, 'JS anchor replace B->C fail', null, false).status !== 1) {
      throw new Error('Replacing baselined env key B with key C must fail (non-collision)');
    }

    const pyCol = path.join(sandbox, 'py-collision');
    const pcGuard = path.join(pyCol, 'scripts', 'guardrails');
    const pcChecks = path.join(pcGuard, 'checks');
    fs.mkdirSync(pcChecks, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check_runner.py'), path.join(pcGuard, 'check_runner.py'));
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check_config_and_migrations.py'), path.join(pcChecks, 'check_config_and_migrations.py'));
    fs.writeFileSync(path.join(pyCol, 'config.yml'), 'api_key: secretAlpha99\ndb_password: secretBeta99\n', 'utf8');
    runSubprocess(pyBin, ['-B', path.join(pcGuard, 'check_runner.py'), '--update-baseline'], pyCol, 'PY anchor update-baseline');
    const pyBase = path.join(pcGuard, 'baselines', 'check_config_and_migrations.baseline.txt');
    const pyBaseLines = splitLines(fs.readFileSync(pyBase, 'utf8'));
    if (pyBaseLines.length !== 2 || pyBaseLines[0] === pyBaseLines[1] || pyBaseLines.some((l) => l.includes('<REDACTED>'))) {
      throw new Error(`PY baseline anchor collision or redaction: ${JSON.stringify(pyBaseLines)}`);
    }
    fs.chmodSync(pyBase, 0o444);
    try {
      runSubprocess(pyBin, ['-B', path.join(pcGuard, 'check_runner.py'), '--prune-resolved'], pyCol, 'PY 0444 baseline prune no-op');
    } finally {
      fs.chmodSync(pyBase, 0o644);
    }
    fs.writeFileSync(path.join(pyCol, 'config.yml'), 'api_key: secretAlpha99\njwt_secret: secretGamma99\n', 'utf8');
    if (runSubprocess(pyBin, ['-B', path.join(pcGuard, 'check_runner.py')], pyCol, 'PY anchor replace B->C fail', null, false).status !== 1) {
      throw new Error('Replacing baselined config key B with key C must fail (non-collision)');
    }

    // 10. Python docker-compose (${VAR:-changeme}, - TOKEN=secret, | block scalar) + Django *_squashed_* + tests/ skip + IndentationError resilience
    const pyE2e = path.join(sandbox, 'py-docker-django');
    const peGuard = path.join(pyE2e, 'scripts', 'guardrails');
    const peChecks = path.join(peGuard, 'checks');
    fs.mkdirSync(peChecks, { recursive: true });
    fs.mkdirSync(path.join(pyE2e, 'orders', 'migrations'), { recursive: true });
    fs.mkdirSync(path.join(pyE2e, 'tests', 'migrations'), { recursive: true });
    fs.mkdirSync(path.join(pyE2e, 'alembic', 'versions'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check_runner.py'), path.join(peGuard, 'check_runner.py'));
    fs.copyFileSync(path.join(REPO_ROOT, 'assets/common/check_config_and_migrations.py'), path.join(peChecks, 'check_config_and_migrations.py'));
    fs.writeFileSync(
      path.join(pyE2e, 'docker-compose.yml'),
      [
        'services:',
        '  app:',
        '    description: |',
        '      password: block_scalar_prose_ignored',
        '    environment:',
        '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-changeme}',
        '      - API_TOKEN=composeListSecret99',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(path.join(pyE2e, 'orders', 'migrations', '0001_initial.py'), '# init\n', 'utf8');
    fs.writeFileSync(path.join(pyE2e, 'orders', 'migrations', '0001_squashed_0002_auto.py'), '# squashed\n', 'utf8');
    fs.writeFileSync(path.join(pyE2e, 'tests', 'migrations', '0001_test.py'), "operations = [migrations.DeleteModel('X')]\n", 'utf8');
    fs.writeFileSync(path.join(pyE2e, 'alembic', 'versions', '0001_bad_indent.py'), 'revision = "r1"\n\t bad_indent\n', 'utf8');
    const peFail = runSubprocess(pyBin, ['-B', path.join(peGuard, 'check_runner.py')], pyE2e, 'PY docker-compose/django fail', null, false);
    const peOut = `${peFail.stdout || ''}\n${peFail.stderr || ''}`;
    if (peFail.status !== 1 || !peOut.includes('API_TOKEN') || peOut.includes('composeListSecret99')) {
      throw new Error(`PY docker-compose check unexpected result (${peFail.status}):\n${peOut}`);
    }
    if (peOut.includes('POSTGRES_PASSWORD') || peOut.includes('0001_squashed') || peOut.includes('tests/migrations') || peOut.includes('block_scalar')) {
      throw new Error(`PY docker-compose/django/tests false positive:\n${peOut}`);
    }
    fs.writeFileSync(
      path.join(pyE2e, 'docker-compose.yml'),
      [
        'services:',
        '  app:',
        '    description: |',
        '      password: block_scalar_prose_ignored',
        '    environment:',
        '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-changeme}',
        '      - API_TOKEN=${API_TOKEN}',
      ].join('\n') + '\n',
      'utf8',
    );
    runSubprocess(pyBin, ['-B', path.join(peGuard, 'check_runner.py')], pyE2e, 'PY docker-compose/django/IndentationError pass');

    console.log('[PASS] E2E monorepo, git-aware env-parity, config/migrations, ReDoS/redaction, anchors, 0444 prune, Py3.8 & junction escapes verified');
  } finally {
    removeDirLink(extLink);
    removeDirLink(escIdxLink);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

function verifyGlobalLinks() {
  const repoReal = fs.realpathSync(REPO_ROOT);
  for (const target of getTargetDirs()) {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat || !stat.isSymbolicLink() || !sameResolvedPath(fs.realpathSync(target), repoReal)) {
      throw new Error(`Global skill path ${normalizePath(target)} does not link to ${normalizePath(repoReal)} (run --install-links)`);
    }
    console.log(`[PASS] Global junction live -> ${normalizePath(target)}`);
  }
}

function installLinks() {
  for (const target of getTargetDirs()) {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) fs.unlinkSync(target);
      else if (stat.isDirectory() && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
      else throw new Error(`Refusing to overwrite non-empty non-link path ${normalizePath(target)}`);
    }
    createDirLink(REPO_ROOT, target);
    console.log(`[PASS] Linked ${normalizePath(target)} -> ${normalizePath(REPO_ROOT)}`);
  }
}

function checkNoSecretLiterals() {
  const tokenPatterns = [
    ['Google API key', /AIza[0-9A-Za-z_-]{35}/],
    ['Stripe secret key', /(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/],
    ['GitHub token', /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/],
    ['AWS key ID', /(?:AKIA|ASIA)[0-9A-Z]{16}/],
    ['OpenAI-style key', /sk-[A-Za-z0-9_-]{20,}/],
    ['PEM private key header', /-----BEGIN (?:RSA|EC|OPENSSH|DSA|PGP|ENCRYPTED) PRIVATE KEY/],
  ];
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ent.name !== '.git' && ent.name !== '__pycache__' && ent.name !== 'node_modules') walk(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        files.push(path.join(dir, ent.name));
      }
    }
  };
  walk(REPO_ROOT);
  const rootReadme = path.resolve(REPO_ROOT, '..', '..', 'README.md');
  if (fs.existsSync(rootReadme)) files.push(rootReadme);
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    for (const [label, re] of tokenPatterns) {
      if (re.test(raw)) {
        throw new Error(`Contiguous synthetic secret literal (${label}) in ${normalizePath(path.relative(REPO_ROOT, file))}`);
      }
    }
  }
  console.log(`[PASS] Zero contiguous secret-like test literals across ${files.length} file(s)`);
}

async function verifyAll(checkLinks) {
  checkNoSecretLiterals();
  const skillPath = path.join(REPO_ROOT, 'SKILL.md');
  const skillContent = fs.readFileSync(skillPath, 'utf8');
  const fmErrors = validateSkillFrontmatter(skillContent);
  if (fmErrors.length > 0) throw new Error(fmErrors.join('\n'));
  console.log(`[PASS] SKILL.md frontmatter & budget (${splitLines(skillContent).length}/${MAX_SKILL_LINES} lines)`);

  const openAiPath = path.join(REPO_ROOT, 'agents', 'openai.yaml');
  if (!fs.existsSync(openAiPath)) throw new Error('Missing skills/engineering-guardrails/agents/openai.yaml');
  const openAiErrors = validateOpenAiYaml(fs.readFileSync(openAiPath, 'utf8'));
  if (openAiErrors.length > 0) throw new Error(openAiErrors.join('\n'));
  console.log('[PASS] agents/openai.yaml verified (allow_implicit_invocation: false)');

  const refDocs = fs.readdirSync(path.join(REPO_ROOT, 'references')).filter((f) => f.endsWith('.md')).sort()
    .map((f) => path.join(REPO_ROOT, 'references', f));
  for (const docPath of refDocs) {
    const count = splitLines(fs.readFileSync(docPath, 'utf8')).length;
    const base = path.basename(docPath);
    if (count > MAX_REF_LINES) throw new Error(`references/${base} exceeds ${MAX_REF_LINES} lines (${count})`);
    console.log(`[PASS] references/${base} budget (${count}/${MAX_REF_LINES} lines)`);
  }

  for (const [rel, name] of [['assets/common/check-runner.mjs', 'check-runner.mjs'], ['assets/common/check_runner.py', 'check_runner.py']]) {
    const count = splitLines(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')).length;
    if (count > MAX_RUNNER_LINES) throw new Error(`${name} exceeds ${MAX_RUNNER_LINES} lines (${count})`);
    console.log(`[PASS] ${name} budget (${count}/${MAX_RUNNER_LINES} lines)`);
  }

  const rootReadme = path.resolve(REPO_ROOT, '..', '..', 'README.md');
  const mdFiles = [skillPath, path.join(REPO_ROOT, 'README.md'), ...(fs.existsSync(rootReadme) ? [rootReadme] : []), ...refDocs];
  const linkErrors = mdFiles.flatMap((f) => checkMarkdownLinks(f));
  if (linkErrors.length > 0) throw new Error(linkErrors.join('\n'));
  console.log(`[PASS] Markdown relative links verified across ${mdFiles.length} file(s)`);

  checkJavaTemplates();

  const pyBin = resolvePythonBin();
  for (const [cmd, args, label] of [
    [process.execPath, [path.join(REPO_ROOT, 'assets', 'common', 'check-runner.mjs'), '--self-test'], 'check-runner.mjs --self-test'],
    [pyBin, ['-B', path.join(REPO_ROOT, 'assets', 'common', 'check_runner.py'), '--self-test'], 'check_runner.py --self-test'],
  ]) {
    const res = runSubprocess(cmd, args, os.tmpdir(), label);
    if (!`${res.stdout}${res.stderr}`.includes('[PASS]')) throw new Error(`${label} missing [PASS]`);
    console.log(`[PASS] ${label} OK (neutral CWD)`);
  }

  await verifyE2ERegressions(pyBin);
  if (checkLinks) verifyGlobalLinks();
}

function runSelfTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-verify-selftest-'));
  try {
    if (validateSkillFrontmatter('---\nname: wrong\n---\n').length < 2) throw new Error('Should reject bad frontmatter');
    if (validateOpenAiYaml('policy:\n  allow_implicit_invocation: true\n').length !== 1) throw new Error('Should reject allow_implicit_invocation: true');
    if (validateOpenAiYaml('policy:\n  allow_implicit_invocation: false\n').length !== 0) throw new Error('Should accept allow_implicit_invocation: false');
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    if (getTargetDirs(fakeHome).length !== 2) throw new Error('Default getTargetDirs should return 2 targets');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    if (getTargetDirs(fakeHome).length !== 4) throw new Error('getTargetDirs should include .claude & .codex when parent dirs exist');
    const mdFile = path.join(tmpDir, 'sample.md');
    fs.writeFileSync(mdFile, '[ok](https://example.com)\n`[ignored](./x.md)`\n[bad](./missing.md)\n', 'utf8');
    if (checkMarkdownLinks(mdFile).length !== 1) throw new Error('Should catch 1 broken link');
    console.log('[PASS] verify-skill internal self-test verified');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  for (const a of args) {
    if (a !== '--self-test' && a !== '--check-links' && a !== '--install-links') {
      console.error(`[ERROR] Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  try {
    if (args.has('--self-test')) runSelfTests();
    if (args.has('--install-links')) installLinks();
    await verifyAll(args.has('--check-links') || args.has('--install-links'));
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
  }
}
main();

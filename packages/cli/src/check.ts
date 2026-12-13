import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { AppManifest } from "@embody/core";
import type * as TypeScript from "typescript";

/** Lines of one file that are not declarations. */
export interface FileCount {
  readonly path: string;
  readonly lines: number;
}

/** A hook that seems to repeat what a declaration already does. */
export interface DuplicateHook {
  readonly path: string;
  readonly line: number;
  readonly hook: string;
  readonly suggestion: string;
}

export interface CheckReport {
  readonly appId: string;
  readonly directory: string;
  /** Non-declarative lines: code inside functions, scripts, styles and markup. */
  readonly lines: number;
  readonly files: readonly FileCount[];
  readonly duplicates: readonly DuplicateHook[];
  readonly budget?: number;
  readonly overBudget: boolean;
}

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  ".embody",
  ".git",
  "coverage",
  "test",
  "tests",
  "__tests__",
]);
const CODE = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const MARKUP = new Set([".css", ".scss", ".html", ".svelte", ".vue"]);
const IGNORED_FILE =
  /(\.test|\.spec|\.integration|\.d)\.[cm]?[jt]sx?$|^(vitest|vite|eslint|prettier|tsup|playwright)\.[^.]+\.[cm]?[jt]s$/;

async function sourceFiles(root: string, directory = root): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name) && !entry.name.startsWith("."))
        files.push(...(await sourceFiles(root, path)));
    } else if (
      !IGNORED_FILE.test(entry.name) &&
      (CODE.has(extname(entry.name)) || MARKUP.has(extname(entry.name)))
    )
      files.push(path);
  }
  return files.sort();
}

type Ts = typeof TypeScript;
type Node = TypeScript.Node;

/**
 * Counts the lines of code that run, as opposed to declarations: the bodies of functions, except
 * a function whose body is just an object literal (such as `definePlugin(base, (define) => ({ … }))`),
 * which is walked instead, plus top-level statements that are not imports, exports or
 * declarations of values. Whole files count under `scripts/` and for CSS and HTML.
 */
function countCode(
  ts: Ts,
  path: string,
  text: string,
): { lines: Set<number>; source: TypeScript.SourceFile } {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  const textLines = text.split("\n");
  const mark = (node: Node) => {
    const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
    const end = source.getLineAndCharacterOfPosition(node.getEnd()).line;
    for (let line = start; line <= end; line += 1) if (textLines[line]?.trim()) lines.add(line);
  };
  const isFunction = (node: Node) =>
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node) ||
    ts.isConstructorDeclaration(node);
  const declarativeBody = (node: Node) => {
    if (!ts.isArrowFunction(node)) return false;
    let body: Node = node.body;
    while (ts.isParenthesizedExpression(body)) body = body.expression;
    return ts.isObjectLiteralExpression(body);
  };
  const visit = (node: Node): void => {
    if (isFunction(node)) {
      if (declarativeBody(node)) ts.forEachChild(node, visit);
      else mark(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isVariableStatement(statement) ||
      ts.isExportAssignment(statement) ||
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement)
    )
      visit(statement);
    else mark(statement); // Top-level code that runs: loops, calls, conditionals.
  }
  return { lines, source };
}

const HOOK_KEY = /\.(before|after)(Create|Update|Delete)$/;
const HOOK_HELPER = /^(before|after)(Create|Update|Delete)$/;

/** Finds hooks whose body repeats a declaration: reference checks and state rules. */
function duplicateHooks(
  ts: Ts,
  path: string,
  source: TypeScript.SourceFile,
  manifest: AppManifest,
): DuplicateHook[] {
  const found: DuplicateHook[] = [];
  const entities = Object.entries(manifest.entities);
  const report = (entity: string | undefined, hook: string, body: Node) => {
    const match = entities.find(
      ([target]) => entity !== undefined && (target === entity || target.endsWith(`.${entity}`)),
    );
    if (match === undefined) return;
    const [target, definition] = match;
    const declarations = definition.declarations;
    const text = body.getText(source);
    const line = source.getLineAndCharacterOfPosition(body.getStart(source)).line + 1;
    const add = (suggestion: string) =>
      found.push({ path, line, hook: `${target}.${hook}`, suggestion });
    const properties = Object.keys((definition.schema as { properties?: object }).properties ?? {});
    for (const field of properties.filter((name) => /Ids?$/.test(name)))
      if (
        new RegExp(`\\b${field}\\b`).test(text) &&
        /\.(get|getMany)\(/.test(text) &&
        !declarations?.references?.some((reference) => reference.field === field)
      )
        add(`checks that ${field} exists; declare it with ref() and drop the hook`);
    for (const reference of declarations?.references ?? [])
      if (new RegExp(`\\b${reference.field}\\b`).test(text) && /\.(get|getMany)\(/.test(text))
        add(`checks ${reference.field}, which ref() already checks; drop the lookup`);
    if (
      declarations?.states === undefined &&
      /\b(status|state|stage)\b/.test(text) &&
      /(throw|veto)/i.test(text)
    )
      add("enforces a status rule; declare states (transitions, requires) instead");
    if (/\brevision\b/.test(text) && /(throw|veto|conflict)/i.test(text))
      add("checks a revision; declare concurrency: 'revision' instead");
  };
  const visit = (node: Node): void => {
    // `"plugin.entity.beforeUpdate": (payload, ctx) => { … }` in a hooks map.
    if (ts.isPropertyAssignment(node)) {
      const name =
        ts.isStringLiteral(node.name) || ts.isIdentifier(node.name) ? node.name.text : undefined;
      const match = name === undefined ? null : HOOK_KEY.exec(name);
      if (match && name !== undefined) {
        const parts = name.split(".");
        report(parts.slice(0, -1).join("."), `${match[1]}${match[2]}`, node.initializer);
      }
    }
    // `define.beforeUpdate("card", (payload, ctx) => { … })`.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const helper = node.expression.name.text;
      const [entity, handler] = node.arguments;
      if (
        HOOK_HELPER.test(helper) &&
        entity !== undefined &&
        ts.isStringLiteral(entity) &&
        handler !== undefined
      )
        report(entity.text, helper, handler);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Counts an app's non-declarative lines and finds hooks that repeat declarations. */
export async function checkApp(app: {
  readonly appId: string;
  readonly directory: string;
  readonly manifest: AppManifest;
  readonly budget?: number;
}): Promise<CheckReport> {
  // TypeScript is CommonJS: its API is the default export.
  const ts = (await import("typescript")).default as unknown as Ts;
  const files: FileCount[] = [];
  const duplicates: DuplicateHook[] = [];
  for (const path of await sourceFiles(app.directory)) {
    const text = await readFile(path, "utf8");
    const name = relative(app.directory, path);
    const whole = MARKUP.has(extname(path)) || name.split(/[\\/]/)[0] === "scripts";
    if (whole) {
      files.push({ path: name, lines: text.split("\n").filter((line) => line.trim()).length });
      continue;
    }
    const { lines, source } = countCode(ts, path, text);
    if (lines.size > 0) files.push({ path: name, lines: lines.size });
    duplicates.push(...duplicateHooks(ts, name, source, app.manifest));
  }
  const total = files.reduce((sum, file) => sum + file.lines, 0);
  return {
    appId: app.appId,
    directory: app.directory,
    lines: total,
    files: files.sort((left, right) => right.lines - left.lines),
    duplicates,
    ...(app.budget === undefined ? {} : { budget: app.budget }),
    overBudget: app.budget !== undefined && total > app.budget,
  };
}

/** The `embody.check.budget` of an app's package.json, if any. */
export async function budgetOf(directory: string): Promise<number | undefined> {
  try {
    const value = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as {
      embody?: { check?: { budget?: unknown } };
    };
    const budget = value.embody?.check?.budget;
    return typeof budget === "number" && Number.isInteger(budget) && budget >= 0
      ? budget
      : undefined;
  } catch {
    return undefined;
  }
}

/** A human-readable report. */
export function formatCheck(report: CheckReport): string {
  const lines = [
    `${report.appId}: ${report.lines} non-declarative lines${report.budget === undefined ? "" : ` (budget ${report.budget}${report.overBudget ? ", OVER" : ""})`}`,
    ...report.files.slice(0, 15).map((file) => `  ${String(file.lines).padStart(5)}  ${file.path}`),
    ...(report.files.length > 15 ? [`  …and ${report.files.length - 15} more files`] : []),
    ...report.duplicates.map(
      (hook) => `  hook ${hook.hook} (${hook.path}:${hook.line}) ${hook.suggestion}`,
    ),
  ];
  return lines.join("\n");
}

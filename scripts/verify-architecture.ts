import fs from "node:fs";
import path from "node:path";

/**
 * Tanage Layer 8 — Hexagonal Architecture Boundary Verifier (`pnpm arch:verify`).
 * Scans `src/**`, `shared/**`, and the pure hexagonal core of `server/`
 * (`ports.ts`, `app.ts`, `domain/**`, `middleware/**`, `routes/**`) after stripping
 * comments & string-safe tokens so `tsconfig.app.json` NEVER suffers Node/DB/logger leakage.
 */

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly detail: string;
}

const ROOT_DIR = process.cwd();

const FORBIDDEN_PACKAGES = [
  "drizzle-orm",
  "postgres",
  "@electric-sql/pglite",
  "aws4fetch",
  "bullmq",
  "web-push",
  "croner",
  "pino",
  "pino-pretty",
  "@sentry/node",
] as const;

const FORBIDDEN_SERVER_BETTER_AUTH_EXACT = new Set<string>([
  "better-auth",
  "@better-auth/passkey",
]);

const FORBIDDEN_SERVER_BETTER_AUTH_PREFIXES = [
  "better-auth/api",
  "better-auth/plugins",
  "better-auth/adapters",
] as const;

const FORBIDDEN_SERVER_INTERNAL_PREFIXES = [
  "server/db/",
  "server/adapters/",
  "server/index",
  "server/instrument",
  "server/static-pwa",
  "server/workers/",
] as const;

/**
 * Strips single-line (`// ...`) and block (`/* ... *\/`) comments while preserving
 * exact newline counts so line numbers stay accurate and regex/string literals
 * (including URLs like `https://...`) remain intact.
 */
function stripCommentsPreserveLines(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  let state:
    | "code"
    | "single"
    | "double"
    | "template"
    | "line_comment"
    | "block_comment" = "code";

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (state === "line_comment") {
      if (ch === "\n") {
        out += "\n";
        state = "code";
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }

    if (state === "block_comment") {
      if (ch === "*" && next === "/") {
        out += "  ";
        i += 2;
        state = "code";
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (state === "single") {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") state = "code";
      i += 1;
      continue;
    }

    if (state === "double") {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') state = "code";
      i += 1;
      continue;
    }

    if (state === "template") {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "`") state = "code";
      i += 1;
      continue;
    }

    // state === "code"
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      state = "line_comment";
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      state = "block_comment";
      continue;
    }
    if (ch === "'") {
      out += ch;
      state = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      out += ch;
      state = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      out += ch;
      state = "template";
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Strips string literal contents (preserving newlines) for identifier scanning
 * so strings containing "process." or "Buffer." don't trigger false positives.
 */
function stripStringContentsPreserveLines(codeWithoutComments: string): string {
  let out = "";
  let i = 0;
  const len = codeWithoutComments.length;
  let quote: "'" | '"' | "`" | null = null;

  while (i < len) {
    const ch = codeWithoutComments[i]!;
    const next = i + 1 < len ? codeWithoutComments[i + 1]! : "";

    if (quote !== null) {
      if (ch === "\\" && i + 1 < len) {
        out += next === "\n" ? " \n" : "  ";
        i += 2;
        continue;
      }
      if (ch === quote) {
        out += ch;
        quote = null;
        i += 1;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function collectTsFiles(targetPath: string): string[] {
  if (!fs.existsSync(targetPath)) return [];
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    return /\.(ts|tsx|mts|cts)$/.test(targetPath) ? [targetPath] : [];
  }

  const results: string[] = [];
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function normalizePosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function isForbiddenSpecifier(
  specifier: string,
  fromFileAbs: string,
  zone: "frontend-shared" | "server-hex-core",
): string | null {
  const clean = specifier.trim();
  if (clean.startsWith("node:")) {
    return `Forbidden Node built-in module "${clean}"`;
  }

  for (const pkg of FORBIDDEN_PACKAGES) {
    if (clean === pkg || clean.startsWith(`${pkg}/`)) {
      return `Forbidden backend package "${clean}"`;
    }
  }

  if (FORBIDDEN_SERVER_BETTER_AUTH_EXACT.has(clean)) {
    return `Forbidden server-side auth package "${clean}"`;
  }

  for (const prefix of FORBIDDEN_SERVER_BETTER_AUTH_PREFIXES) {
    if (clean === prefix || clean.startsWith(`${prefix}/`)) {
      return `Forbidden server-side auth package "${clean}"`;
    }
  }

  if (clean.startsWith(".")) {
    const resolvedAbs = path.resolve(path.dirname(fromFileAbs), clean);
    const relFromRoot = normalizePosix(path.relative(ROOT_DIR, resolvedAbs));
    for (const forbiddenPrefix of FORBIDDEN_SERVER_INTERNAL_PREFIXES) {
      if (
        relFromRoot === forbiddenPrefix ||
        relFromRoot.startsWith(forbiddenPrefix)
      ) {
        return `Forbidden internal server import "${clean}" -> "${relFromRoot}"`;
      }
    }
  } else if (zone === "frontend-shared") {
    for (const forbiddenPrefix of FORBIDDEN_SERVER_INTERNAL_PREFIXES) {
      if (clean.includes(forbiddenPrefix)) {
        return `Forbidden server module import "${clean}"`;
      }
    }
  }

  return null;
}

function scanFile(
  fileAbs: string,
  zone: "frontend-shared" | "server-hex-core",
): Violation[] {
  const relFile = normalizePosix(path.relative(ROOT_DIR, fileAbs));
  const raw = fs.readFileSync(fileAbs, "utf8");
  const stripped = stripCommentsPreserveLines(raw);
  const violations: Violation[] = [];

  // 1. Static import / export ... from / side-effect import
  const staticImportPattern =
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of stripped.matchAll(staticImportPattern)) {
    const specifier = match[1];
    if (!specifier) continue;
    const reason = isForbiddenSpecifier(specifier, fileAbs, zone);
    if (reason) {
      violations.push({
        file: relFile,
        line: lineNumberAt(stripped, match.index ?? 0),
        rule: "FORBIDDEN_IMPORT",
        detail: reason,
      });
    }
  }

  // 2. Dynamic import("...") and require("...")
  const dynamicCallPattern = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of stripped.matchAll(dynamicCallPattern)) {
    const specifier = match[1];
    if (!specifier) continue;
    const reason = isForbiddenSpecifier(specifier, fileAbs, zone);
    if (reason) {
      violations.push({
        file: relFile,
        line: lineNumberAt(stripped, match.index ?? 0),
        rule: "FORBIDDEN_DYNAMIC_IMPORT",
        detail: reason,
      });
    }
  }

  // 3. Disallow Node globals (`process.`, `globalThis.process`, `Buffer.`) in all frontend/shared & hexagonal core files
  const codeOnly = stripStringContentsPreserveLines(stripped);
  const forbiddenGlobals: ReadonlyArray<{
    readonly rule: string;
    readonly pattern: RegExp;
    readonly label: string;
  }> = [
    {
      rule: "FORBIDDEN_NODE_GLOBAL",
      pattern: /\bglobalThis\s*\.\s*process\b/g,
      label: "globalThis.process",
    },
    {
      rule: "FORBIDDEN_NODE_GLOBAL",
      pattern: /(?<![.\w$])process\s*\./g,
      label: "process.*",
    },
    {
      rule: "FORBIDDEN_NODE_GLOBAL",
      pattern: /(?<![.\w$])Buffer\s*\./g,
      label: "Buffer.*",
    },
  ];

  for (const check of forbiddenGlobals) {
    for (const match of codeOnly.matchAll(check.pattern)) {
      violations.push({
        file: relFile,
        line: lineNumberAt(codeOnly, match.index ?? 0),
        rule: check.rule,
        detail: `Forbidden Node global "${check.label}" inside ${zone} (breaks browser tsconfig.app.json)`,
      });
    }
  }

  return violations;
}

function main(): void {
  const frontendSharedTargets = [
    path.resolve(ROOT_DIR, "src"),
    path.resolve(ROOT_DIR, "shared"),
  ];

  const serverHexCoreTargets = [
    path.resolve(ROOT_DIR, "server", "ports.ts"),
    path.resolve(ROOT_DIR, "server", "app.ts"),
    path.resolve(ROOT_DIR, "server", "domain"),
    path.resolve(ROOT_DIR, "server", "middleware"),
    path.resolve(ROOT_DIR, "server", "routes"),
  ];

  const allViolations: Violation[] = [];
  let scannedCount = 0;

  for (const target of frontendSharedTargets) {
    for (const file of collectTsFiles(target)) {
      scannedCount += 1;
      allViolations.push(...scanFile(file, "frontend-shared"));
    }
  }

  for (const target of serverHexCoreTargets) {
    for (const file of collectTsFiles(target)) {
      scannedCount += 1;
      allViolations.push(...scanFile(file, "server-hex-core"));
    }
  }

  if (allViolations.length > 0) {
    console.error(
      `[arch:verify] FAILED: Found ${allViolations.length} hexagonal architecture violation(s) across ${scannedCount} file(s):`,
    );
    for (const v of allViolations) {
      console.error(`  - ${v.file}:${v.line} [${v.rule}] ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `[arch:verify] PASSED: Verified ${scannedCount} files (src/, shared/, hexagonal server core) with 0 boundary violations.`,
  );
}

main();

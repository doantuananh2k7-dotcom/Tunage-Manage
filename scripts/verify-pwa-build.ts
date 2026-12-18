import fs from "node:fs";
import path from "node:path";

/* ============================================================================
 * Tanage — PWA Production Build & Service Worker Precache Verifier
 * Run via `pnpm pwa:verify` (also wired into GitHub Actions CI & Dockerfile).
 * Fails fast if:
 *  - `dist/index.html`, `dist/manifest.webmanifest`, `dist/sw.js`, or `dist/theme-boot.js` is missing
 *  - `manifest.webmanifest` is invalid JSON or references missing icon files
 *  - `sw.js` contains duplicate or conflicting precache entries (which crash
 *    Workbox `precacheAndRoute()` with `add-to-cache-list-conflicting-entries`)
 *  - Required offline App Shell assets are absent or forbidden `/api/` / splash assets leaked in
 * ========================================================================== */

interface PrecacheManifestItem {
  readonly url: string;
  readonly revision: string | null;
}

interface ManifestIcon {
  readonly src: string;
}

interface WebAppManifest {
  readonly name?: string;
  readonly short_name?: string;
  readonly start_url?: string;
  readonly scope?: string;
  readonly display?: string;
  readonly icons?: readonly ManifestIcon[];
  readonly shortcuts?: ReadonlyArray<{ readonly icons?: readonly ManifestIcon[] }>;
}

const DIST_DIR = path.resolve(process.cwd(), "dist");

function assertFileExists(relPath: string): string {
  const fullPath = path.join(DIST_DIR, relPath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`[pwa:verify] Missing required file in dist/: ${relPath}`);
  }
  return fullPath;
}

function extractPrecacheArray(swSource: string): PrecacheManifestItem[] {
  const marker = '"url":"index.html"';
  const markerIdx = swSource.indexOf(marker);
  if (markerIdx === -1) {
    const spacedMarker = swSource.search(/"url"\s*:\s*"index\.html"/);
    if (spacedMarker === -1) {
      throw new Error(
        '[pwa:verify] Could not locate Workbox precache entry for "index.html" in dist/sw.js.',
      );
    }
    return parseBalancedJsonArrayAround(swSource, spacedMarker);
  }
  return parseBalancedJsonArrayAround(swSource, markerIdx);
}

function isUnescapedQuote(source: string, index: number): boolean {
  if (source[index] !== '"') return false;
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function parseBalancedJsonArrayAround(
  source: string,
  anchorIndex: number,
): PrecacheManifestItem[] {
  // Walk backwards strictly BEFORE the anchor's opening quote to find the array's `[`
  let startIdx = -1;
  let depth = 0;
  let inString = false;
  for (let i = anchorIndex - 1; i >= 0; i -= 1) {
    const ch = source[i]!;
    if (isUnescapedQuote(source, i)) {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "]") {
      depth += 1;
    } else if (ch === "[") {
      if (depth === 0) {
        startIdx = i;
        break;
      }
      depth -= 1;
    }
  }

  if (startIdx === -1) {
    throw new Error(
      "[pwa:verify] Could not find opening '[' for precache manifest array in dist/sw.js.",
    );
  }

  // Walk forwards from startIdx to matching closing `]`
  let endIdx = -1;
  depth = 0;
  inString = false;
  for (let i = startIdx; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx === -1) {
    throw new Error(
      "[pwa:verify] Could not find closing ']' for precache manifest array in dist/sw.js.",
    );
  }

  const rawJson = source.slice(startIdx, endIdx + 1);
  const parsed: unknown = JSON.parse(rawJson);
  if (!Array.isArray(parsed)) {
    throw new Error("[pwa:verify] Extracted precache manifest is not an array.");
  }

  const items: PrecacheManifestItem[] = [];
  for (const entry of parsed) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      "url" in entry &&
      typeof (entry as { readonly url?: unknown }).url === "string"
    ) {
      const revisionRaw = (entry as { readonly revision?: unknown }).revision;
      items.push({
        url: (entry as { readonly url: string }).url,
        revision: typeof revisionRaw === "string" ? revisionRaw : null,
      });
    } else {
      throw new Error(
        `[pwa:verify] Unexpected precache entry shape: ${JSON.stringify(entry)}`,
      );
    }
  }
  return items;
}

function normalizeDistAssetPath(rawUrl: string): string {
  return rawUrl.replace(/^\/+/, "").split("?")[0] ?? "";
}

function main(): void {
  if (!fs.existsSync(DIST_DIR)) {
    throw new Error(
      "[pwa:verify] dist/ directory does not exist. Run `pnpm build:web` first.",
    );
  }

  assertFileExists("index.html");
  assertFileExists("theme-boot.js");
  const manifestPath = assertFileExists("manifest.webmanifest");
  const swPath = assertFileExists("sw.js");

  // 1. Validate Web App Manifest JSON & referenced icon assets
  const manifestRaw = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw) as WebAppManifest;
  const requiredFields: ReadonlyArray<keyof WebAppManifest> = [
    "name",
    "short_name",
    "start_url",
    "scope",
    "display",
  ];
  for (const field of requiredFields) {
    if (typeof manifest[field] !== "string" || manifest[field]!.trim() === "") {
      throw new Error(
        `[pwa:verify] manifest.webmanifest is missing required string field "${field}".`,
      );
    }
  }

  const iconRefs = new Set<string>();
  for (const icon of manifest.icons ?? []) {
    if (icon.src) iconRefs.add(icon.src);
  }
  for (const shortcut of manifest.shortcuts ?? []) {
    for (const icon of shortcut.icons ?? []) {
      if (icon.src) iconRefs.add(icon.src);
    }
  }
  if (iconRefs.size === 0) {
    throw new Error("[pwa:verify] manifest.webmanifest declares no icons.");
  }
  for (const src of iconRefs) {
    assertFileExists(normalizeDistAssetPath(src));
  }

  // 2. Validate Service Worker precache entries (strict zero duplicates & zero conflicts)
  const swSource = fs.readFileSync(swPath, "utf8");
  const entries = extractPrecacheArray(swSource);

  const seenRevisions = new Map<string, string | null>();
  const duplicates: string[] = [];
  const conflicts: string[] = [];

  for (const entry of entries) {
    const cleanRel = normalizeDistAssetPath(entry.url);

    if (cleanRel.startsWith("api/") || cleanRel === "api") {
      throw new Error(
        `[pwa:verify] Forbidden API path in SW precache manifest: ${entry.url}`,
      );
    }
    if (cleanRel.includes("apple-splash-")) {
      throw new Error(
        `[pwa:verify] Large splash image leaked into SW precache manifest: ${entry.url}`,
      );
    }

    assertFileExists(cleanRel);

    if (seenRevisions.has(cleanRel)) {
      const prevRev = seenRevisions.get(cleanRel) ?? null;
      if (prevRev !== entry.revision) {
        conflicts.push(
          `${cleanRel} (prev=${String(prevRev)}, next=${String(entry.revision)})`,
        );
      } else {
        duplicates.push(cleanRel);
      }
      continue;
    }

    seenRevisions.set(cleanRel, entry.revision);
  }

  if (conflicts.length > 0) {
    throw new Error(
      `[pwa:verify] Conflicting SW precache revisions detected (will crash Workbox on install):\n  - ${conflicts.join("\n  - ")}`,
    );
  }

  if (duplicates.length > 0) {
    throw new Error(
      `[pwa:verify] Duplicate SW precache entries detected:\n  - ${duplicates.join("\n  - ")}`,
    );
  }

  // 3. Ensure core offline shell entries are precached
  const requiredPrecacheFiles = [
    "index.html",
    "manifest.webmanifest",
    "theme-boot.js",
    "pwa-192x192.png",
    "pwa-512x512.png",
    "maskable-icon-512x512.png",
    "pwa-monochrome-badge.png",
  ] as const;

  for (const reqFile of requiredPrecacheFiles) {
    if (!seenRevisions.has(reqFile)) {
      throw new Error(
        `[pwa:verify] Required offline shell asset missing from SW precache: ${reqFile}`,
      );
    }
  }

  const hasAppJs = [...seenRevisions.keys()].some(
    (k) => k.startsWith("assets/") && k.endsWith(".js"),
  );
  const hasAppCss = [...seenRevisions.keys()].some(
    (k) => k.startsWith("assets/") && k.endsWith(".css"),
  );
  if (!hasAppJs || !hasAppCss) {
    throw new Error(
      "[pwa:verify] SW precache is missing compiled JS or CSS bundle under assets/.",
    );
  }

  console.log(
    `[pwa:verify] PASSED: ${entries.length} unique SW precache entries, ${iconRefs.size} manifest icon(s), 0 duplicates, 0 conflicts.`,
  );
}

main();

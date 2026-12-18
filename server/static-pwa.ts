import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";

/* ============================================================================
 * Tanage Layer 8 — Production Static PWA Server (Outside Hexagonal Core)
 * Mounted ONLY when `NODE_ENV === "production"` and `TANAGE_SERVER_ROLE !== "worker"`.
 * Strictly enforces iOS Standalone PWA cache headers and anti-MIME-HTML 404 rules:
 *  - `/`, `/index.html`, `/sw.js`, `/workbox-*.js`, `/manifest.webmanifest`, `/theme-boot.js`
 *    -> `Cache-Control: no-cache, no-store, must-revalidate`
 *  - `/pwa-*.png`, `/maskable-icon-*.png`, `/apple-*.png`, `/favicon.ico`
 *    -> `Cache-Control: public, max-age=0, must-revalidate`
 *  - `/assets/*`
 *    -> `Cache-Control: public, max-age=31536000, immutable`
 *  - Missing `/api/*` or missing static extensions (`.js`, `.mjs`, `.css`, `.png`,
 *    `.webp`, `.svg`, `.ico`, `.woff2`, `.json`, `.map`, etc.) -> STRICT 404
 * ========================================================================== */

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
};

const STRICT_STATIC_EXTENSIONS = new Set<string>([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".json",
  ".map",
  ".webmanifest",
  ".txt",
  ".xml",
  ".pdf",
]);

const NO_STORE_EXACT_PATHS = new Set<string>([
  "/",
  "/index.html",
  "/sw.js",
  "/manifest.webmanifest",
  "/theme-boot.js",
]);

export function resolvePwaCacheControl(urlPath: string): string {
  if (
    NO_STORE_EXACT_PATHS.has(urlPath) ||
    /^\/workbox-[^/]+\.js$/i.test(urlPath)
  ) {
    return "no-cache, no-store, must-revalidate";
  }

  if (
    urlPath === "/favicon.ico" ||
    /^\/(?:pwa|maskable-icon|apple)-[^/]+\.png$/i.test(urlPath)
  ) {
    return "public, max-age=0, must-revalidate";
  }

  if (urlPath.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }

  return "public, max-age=0, must-revalidate";
}

function resolveContainedFile(distDir: string, rawUrlPath: string): string | null {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawUrlPath);
  } catch {
    return null;
  }

  if (decodedPath.includes("\0")) return null;
  const relativePath = decodedPath.replace(/^\/+/, "");
  const candidate = path.resolve(distDir, relativePath);
  const relativeFromRoot = path.relative(distDir, candidate);
  if (
    relativeFromRoot.startsWith("..") ||
    path.isAbsolute(relativeFromRoot)
  ) {
    return null;
  }
  return candidate;
}

function resolveSafeStorageOrigin(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return ` ${parsed.origin}`;
    }
  } catch {
    // Ignore malformed CSP_STORAGE_ORIGIN override
  }
  return "";
}

export function buildStaticPwaCsp(rawStorageOrigin = process.env.CSP_STORAGE_ORIGIN): string {
  const extraOrigin = resolveSafeStorageOrigin(rawStorageOrigin);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: https://*.r2.cloudflarestorage.com${extraOrigin}`,
    `media-src 'self' blob: https://*.r2.cloudflarestorage.com${extraOrigin}`,
    `connect-src 'self' https://*.r2.cloudflarestorage.com${extraOrigin} https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://*.ingest.de.sentry.io`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "font-src 'self' data:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

function createStaticFileResponse(
  filePath: string,
  cacheControl: string,
  isHead: boolean,
  options: {
    readonly reqPath: string;
    readonly csp: string;
    readonly isHttps: boolean;
  },
): Response {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";

  const headers = new Headers({
    "Content-Type": contentType,
    "Content-Length": String(stat.size),
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
    "Content-Security-Policy": options.csp,
  });

  if (options.reqPath === "/sw.js") {
    headers.set("Service-Worker-Allowed", "/");
  }

  if (options.isHttps) {
    headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  if (isHead) {
    return new Response(null, { status: 200, headers });
  }

  const nodeStream = fs.createReadStream(filePath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  return new Response(webStream, { status: 200, headers });
}

export interface ProductionAppWrapperOptions {
  readonly distDir?: string;
}

/**
 * Wraps the pure hexagonal `apiApp` in production so:
 *  - `/api/*` is forwarded straight to `apiApp.fetch(c.req.raw, c.env)` (preserving
 *    exact Node `getConnInfo` socket info AND Bun `WeakMap<Request, ip>` identity)
 *  - Non-`/api/*` serves static PWA assets from `./dist` with strict iOS cache rules
 *    and strict 404 for any missing static asset extension (never MIME text/html fallback)
 */
export function createProductionPwaApp(
  apiApp: { fetch: (req: Request, env?: unknown) => Response | Promise<Response> },
  options: ProductionAppWrapperOptions = {},
): Hono {
  const distDir = path.resolve(options.distDir ?? path.resolve(process.cwd(), "dist"));
  const indexHtmlPath = path.join(distDir, "index.html");
  const staticCsp = buildStaticPwaCsp();
  const rootApp = new Hono();

  rootApp.all("/api/*", (c) => apiApp.fetch(c.req.raw, c.env));
  rootApp.all("/api", (c) => apiApp.fetch(c.req.raw, c.env));

  rootApp.on(["GET", "HEAD"], "*", (c) => {
    const reqPath = c.req.path;
    const isHead = c.req.method === "HEAD";
    const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    const isHttps = forwardedProto === "https" || c.req.url.startsWith("https://");

    // Defensive double-guard: never serve SPA HTML for any `/api` path
    if (reqPath === "/api" || reqPath.startsWith("/api/")) {
      return c.text("Not Found", 404);
    }

    if (reqPath !== "/") {
      const candidate = resolveContainedFile(distDir, reqPath);
      if (candidate && fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return createStaticFileResponse(
            candidate,
            resolvePwaCacheControl(reqPath),
            isHead,
            { reqPath, csp: staticCsp, isHttps },
          );
        }
      }

      // Any missing static asset extension MUST return strict 404 (prevents iOS white screen)
      const ext = path.extname(reqPath).toLowerCase();
      if (ext.length > 0 && STRICT_STATIC_EXTENSIONS.has(ext)) {
        return c.text("Asset Not Found", 404, {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
      }
    }

    if (fs.existsSync(indexHtmlPath)) {
      return createStaticFileResponse(
        indexHtmlPath,
        "no-cache, no-store, must-revalidate",
        isHead,
        { reqPath: "/index.html", csp: staticCsp, isHttps },
      );
    }

    return c.text("Tanage production web bundle not found", 404, {
      "Cache-Control": "no-store",
    });
  });

  return rootApp;
}

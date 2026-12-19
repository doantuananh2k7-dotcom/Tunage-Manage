import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import type { ProxyOptions } from "vite";
import { VitePWA } from "vite-plugin-pwa";

function resolveBuildSha(): string {
  const fromEnv = process.env.TANAGE_BUILD_SHA?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv.slice(0, 64);
  }
  try {
    const gitSha = execSync("git rev-parse --short HEAD", {
      cwd: __dirname,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (gitSha.length > 0) {
      return gitSha.slice(0, 64);
    }
  } catch {
    // Non-git workspace or git unavailable inside minimal container
  }
  return "local-dev";
}

const buildSha = resolveBuildSha();
const buildTime =
  process.env.TANAGE_BUILD_TIME?.trim() || new Date().toISOString();
const buildId =
  process.env.TANAGE_BUILD_ID ??
  `tanage-${buildSha}-${buildTime.replace(/[:.]/g, "-")}`;

const enableLanHttps = process.env.VITE_LAN_HTTPS === "true";
const apiTarget = process.env.TANAGE_API_TARGET ?? "http://127.0.0.1:8787";

const certPath = path.resolve(__dirname, ".certs/cert.pem");
const keyPath = path.resolve(__dirname, ".certs/key.pem");
const hasMkcertFiles = fs.existsSync(certPath) && fs.existsSync(keyPath);

const customHttpsOptions =
  enableLanHttps && hasMkcertFiles
    ? {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      }
    : undefined;

const apiProxyConfig: Record<string, ProxyOptions> = {
  "/api": {
    target: apiTarget,
    changeOrigin: true,
    xfwd: true,
    timeout: 0,
    proxyTimeout: 0,
    configure: (proxy) => {
      proxy.on("proxyReq", (proxyReq, req) => {
        if (req.url?.startsWith("/api/v1/realtime")) {
          // Disable gzip buffering so EventSource frames flush immediately over LAN/iOS
          proxyReq.setHeader("Accept-Encoding", "identity");
          proxyReq.setHeader("Cache-Control", "no-cache");
        }
      });
    },
  },
};

export default defineConfig({
  plugins: [
    ...(enableLanHttps && !hasMkcertFiles ? [basicSsl()] : []),
    react(),
    tailwindcss(),
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src/pwa",
      filename: "sw.ts",
      registerType: "prompt",
      injectRegister: false,
      pwaAssets: {
        disabled: false,
        config: true,
        overrideManifestIcons: true,
        injectThemeColor: false,
        integration: {
          publicDir: path.resolve(__dirname, "public/brand"),
        },
      },
      manifest: {
        id: "/",
        name: "Tanage — Quản Lý Thời Gian & Giảng Dạy",
        short_name: "Tanage",
        description:
          "Hệ điều hành cá nhân quản lý nhịp sinh hoạt, lịch học đại học, nghiên cứu lập trình và quản lý dạy thêm của Tuấn Anh.",
        lang: "vi",
        dir: "ltr",
        start_url: "/",
        scope: "/",
        display: "standalone",
        display_override: ["standalone"],
        launch_handler: {
          client_mode: ["navigate-existing", "auto"],
        },
        orientation: "portrait-primary",
        theme_color: "#0A1310",
        background_color: "#0A1310",
        categories: ["productivity", "education"],
        shortcuts: [
          {
            name: "Nhịp sống hôm nay",
            short_name: "Nhịp sống",
            description: "Mở lịch trình sinh hoạt và thói quen hằng ngày",
            url: "/?tab=routine",
            icons: [
              {
                src: "/pwa-192x192.png",
                sizes: "192x192",
                type: "image/png",
                purpose: "any",
              },
            ],
          },
          {
            name: "Ca dạy thêm",
            short_name: "Dạy thêm",
            description: "Mở lịch ca dạy, giáo án từng buổi và tiến độ học viên",
            url: "/?tab=tutoring",
            icons: [
              {
                src: "/pwa-192x192.png",
                sizes: "192x192",
                type: "image/png",
                purpose: "any",
              },
            ],
          },
          {
            name: "Code Lab",
            short_name: "Code Lab",
            description: "Mở ghi chú kiến trúc, tự học và nghiên cứu lập trình",
            url: "/?tab=codelab",
            icons: [
              {
                src: "/pwa-192x192.png",
                sizes: "192x192",
                type: "image/png",
                purpose: "any",
              },
            ],
          },
        ],
      },
      includeAssets: [],
      includeManifestIcons: false,
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,woff2,svg,png,ico}"],
        globIgnores: [
          "**/apple-splash-*.png",
          "**/brand/icon-source.png",
          "**/*sentry*.js",
          "**/manifest.webmanifest",
        ],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
      devOptions: {
        enabled: process.env.VITE_PWA_DEV === "true",
        type: "module",
        navigateFallback: "index.html",
      },
    }),
  ],
  server: {
    https: customHttpsOptions,
    proxy: apiProxyConfig,
  },
  preview: {
    https: customHttpsOptions,
    proxy: apiProxyConfig,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (!normalized.includes("/node_modules/")) return undefined;
          if (
            normalized.includes("/node_modules/react/") ||
            normalized.includes("/node_modules/react-dom/") ||
            normalized.includes("/node_modules/scheduler/")
          ) {
            return "vendor-react";
          }
          if (
            normalized.includes("/node_modules/motion/") ||
            normalized.includes("/node_modules/framer-motion/") ||
            normalized.includes("/node_modules/@number-flow/")
          ) {
            return "vendor-motion";
          }
          if (normalized.includes("/node_modules/@base-ui/")) {
            return "vendor-base-ui";
          }
          if (
            normalized.includes("/node_modules/dexie") ||
            normalized.includes("/node_modules/@tanstack/") ||
            normalized.includes("/node_modules/zustand/")
          ) {
            return "vendor-data";
          }
          if (
            normalized.includes("/node_modules/zod/") ||
            normalized.includes("/node_modules/better-auth/") ||
            normalized.includes("/node_modules/@better-auth/") ||
            normalized.includes("/node_modules/hono/")
          ) {
            return "vendor-sync";
          }
          return undefined;
        },
      },
    },
  },
  define: {
    __TANAGE_BUILD_ID__: JSON.stringify(buildId),
    __TANAGE_BUILD_SHA__: JSON.stringify(buildSha),
    __TANAGE_BUILD_TIME__: JSON.stringify(buildTime),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});

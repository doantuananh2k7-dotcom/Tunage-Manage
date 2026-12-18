/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_SENTRY_ENVIRONMENT?: string;
  readonly VITE_LAN_HTTPS?: string;
  readonly VITE_PWA_DEV?: string;
  readonly VITE_DEFAULT_TRANSPORT_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __TANAGE_BUILD_SHA__: string;
declare const __TANAGE_BUILD_TIME__: string;

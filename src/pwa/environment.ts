export type DisplayMode = "standalone" | "browser";
export type PlatformOS = "ios" | "android" | "desktop";

export interface InAppBrowserInfo {
  readonly isInAppBrowser: boolean;
  readonly appName: string | null;
}

export interface PWAEnvironment {
  readonly displayMode: DisplayMode;
  readonly os: PlatformOS;
  readonly isInAppBrowser: boolean;
  readonly inAppBrowserName: string | null;
  readonly isSafari: boolean;
}

const IN_APP_BROWSER_REGEX =
  /\b(Zalo|FBAN|FBAV|FB_IAB|FBIOS|Instagram|BytedanceWebview|musical_ly|TikTok|Line|MicroMessenger)\b/i;

export function detectDisplayMode(): DisplayMode {
  if (typeof window === "undefined") {
    return "browser";
  }
  const matchesStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  const isIOSStandalone = window.navigator.standalone === true;
  return matchesStandalone || isIOSStandalone ? "standalone" : "browser";
}

export function detectPlatformOS(userAgent?: string): PlatformOS {
  if (typeof navigator === "undefined" && !userAgent) {
    return "desktop";
  }
  const ua = userAgent ?? navigator.userAgent;
  const maxTouchPoints =
    typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0;

  if (/iPhone|iPad|iPod/i.test(ua)) {
    return "ios";
  }
  // iPadOS 13+ reports Macintosh UA with multi-touch hardware
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) {
    return "ios";
  }
  if (/Android/i.test(ua)) {
    return "android";
  }
  return "desktop";
}

export function detectInAppBrowser(userAgent?: string): InAppBrowserInfo {
  if (typeof window === "undefined") {
    return { isInAppBrowser: false, appName: null };
  }
  const ua = userAgent ?? navigator.userAgent;

  if ("TelegramWebviewProxy" in window || "TelegramWebview" in window) {
    return { isInAppBrowser: true, appName: "Telegram" };
  }

  const match = IN_APP_BROWSER_REGEX.exec(ua);
  if (!match) {
    return { isInAppBrowser: false, appName: null };
  }

  const token = match[1].toLowerCase();
  if (token === "zalo") {
    return { isInAppBrowser: true, appName: "Zalo" };
  }
  if (
    token === "fban" ||
    token === "fbav" ||
    token === "fb_iab" ||
    token === "fbios"
  ) {
    return { isInAppBrowser: true, appName: "Facebook / Messenger" };
  }
  if (token === "instagram") {
    return { isInAppBrowser: true, appName: "Instagram" };
  }
  if (
    token === "bytedancewebview" ||
    token === "musical_ly" ||
    token === "tiktok"
  ) {
    return { isInAppBrowser: true, appName: "TikTok" };
  }
  if (token === "line") {
    return { isInAppBrowser: true, appName: "LINE" };
  }
  if (token === "micromessenger") {
    return { isInAppBrowser: true, appName: "WeChat" };
  }

  return { isInAppBrowser: true, appName: "Trình duyệt nhúng" };
}

export function detectIsSafari(userAgent?: string): boolean {
  const ua =
    userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  return (
    /Safari/i.test(ua) &&
    !/Chrome|CriOS|FxiOS|EdgiOS|OPiOS|Android/i.test(ua)
  );
}

export function getPWAEnvironment(): PWAEnvironment {
  const displayMode = detectDisplayMode();
  const os = detectPlatformOS();
  const inApp = detectInAppBrowser();
  const isSafari = detectIsSafari();

  return {
    displayMode,
    os,
    isInAppBrowser: inApp.isInAppBrowser,
    inAppBrowserName: inApp.appName,
    isSafari,
  };
}

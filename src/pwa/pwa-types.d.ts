export interface BeforeInstallPromptChoiceResult {
  readonly outcome: "accepted" | "dismissed";
  readonly platform: string;
}

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: readonly string[];
  readonly userChoice: Promise<BeforeInstallPromptChoiceResult>;
  prompt(): Promise<void>;
}

export interface VirtualKeyboard extends EventTarget {
  overlaysContent: boolean;
  readonly boundingRect: DOMRectReadOnly;
  show(): void;
  hide(): void;
}

export interface LaunchParams {
  readonly targetURL?: string;
}

export interface LaunchQueue {
  setConsumer(consumer: (launchParams: LaunchParams) => void): void;
}

export interface SwSkipWaitingMessage {
  readonly type: "SKIP_WAITING";
}

export interface SwActivatedBroadcast {
  readonly type: "SW_ACTIVATED";
  readonly buildId: string;
  readonly activatedAt: number;
}

export interface SwPushNavigateMessage {
  readonly type: "TANAGE_PUSH_NAVIGATE";
  readonly targetPath: string;
  readonly targetUrl?: string;
  readonly eventId?: string;
}

declare global {
  const __TANAGE_BUILD_ID__: string;

  interface Navigator {
    /** iOS / iPadOS Safari standalone Home Screen flag */
    readonly standalone?: boolean;
    /** Progressive VirtualKeyboard API (Chromium Android/Desktop) */
    readonly virtualKeyboard?: VirtualKeyboard;
    /** Badging API (iOS Home Screen PWA, Android, Desktop Chromium) */
    setAppBadge?(contents?: number): Promise<void>;
    clearAppBadge?(): Promise<void>;
  }

  interface Window {
    readonly TelegramWebviewProxy?: unknown;
    readonly TelegramWebview?: unknown;
    readonly launchQueue?: LaunchQueue;
  }

  interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent;
    appinstalled: Event;
  }

  interface DocumentEventMap {
    freeze: Event;
    resume: Event;
  }
}

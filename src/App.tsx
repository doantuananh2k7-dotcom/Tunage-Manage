import { Suspense, lazy } from "react";
import { LazyMotion, MotionConfig, domMax } from "motion/react";
import { ShellSkeleton } from "@/app/shell/ShellSkeleton";
import { AppLockGuard } from "@/features/auth-ui/AppLockGuard";
import { GestureLockProvider } from "@/lib/gesture-arbiter";
import { TanageDataProvider } from "@/providers/TanageDataProvider";
import { PWALifecycleProvider } from "@/pwa/PWALifecycleProvider";
import { ThemeProvider } from "@/pwa/theme";

const loadAppShell = () =>
  import("@/app/shell/AppShell").then((m) => ({ default: m.AppShell }));

const LazyAppShell = lazy(loadAppShell);

const preloadAppShell = () => {
  void loadAppShell();
};

export function App() {
  return (
    <LazyMotion features={domMax} strict>
      <MotionConfig reducedMotion="user">
        <ThemeProvider>
          <AppLockGuard preloadAppShell={preloadAppShell}>
            <TanageDataProvider>
              <GestureLockProvider>
                <PWALifecycleProvider>
                  <Suspense fallback={<ShellSkeleton rows={4} />}>
                    <LazyAppShell />
                  </Suspense>
                </PWALifecycleProvider>
              </GestureLockProvider>
            </TanageDataProvider>
          </AppLockGuard>
        </ThemeProvider>
      </MotionConfig>
    </LazyMotion>
  );
}

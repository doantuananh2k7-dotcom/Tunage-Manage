import { LazyMotion, MotionConfig, domMax } from "motion/react";
import { AppShell } from "@/app/shell/AppShell";
import { GestureLockProvider } from "@/lib/gesture-arbiter";
import { TanageDataProvider } from "@/providers/TanageDataProvider";
import { PWALifecycleProvider } from "@/pwa/PWALifecycleProvider";
import { ThemeProvider } from "@/pwa/theme";

export function App() {
  return (
    <LazyMotion features={domMax} strict>
      <MotionConfig reducedMotion="user">
        <ThemeProvider>
          <TanageDataProvider>
            <GestureLockProvider>
              <PWALifecycleProvider>
                <AppShell />
              </PWALifecycleProvider>
            </GestureLockProvider>
          </TanageDataProvider>
        </ThemeProvider>
      </MotionConfig>
    </LazyMotion>
  );
}

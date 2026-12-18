import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/be-vietnam-pro/400.css";
import "@fontsource/be-vietnam-pro/500.css";
import "@fontsource/be-vietnam-pro/600.css";
import "@fontsource/be-vietnam-pro/700.css";
import "@fontsource-variable/jetbrains-mono";
import "@/styles/app.css";
import { App } from "@/App";
import { AppErrorBoundary } from "@/components/system/AppErrorBoundary";
import { initClientObservability } from "@/observability/client-telemetry";

initClientObservability();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Tanage mount point #root not found.");
}

createRoot(rootElement).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);

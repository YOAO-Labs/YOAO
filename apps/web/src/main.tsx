import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { initializeErrorReporting } from "./utils/errorReporting";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { initThemeFromStorage } from "./hooks/useTheme";
import { mountOverlayScrollbars } from "./lib/overlayScrollbars";
import { bindAuthQueryCache } from "./stores/authQueryCache";
import { bindAuthStorage } from "./stores/authStore";
import { bindSettingsHistoryGuard } from "./hooks/useUnsavedSettingsGuard";
import { bootstrapDesktopAssetTransport } from "./api/desktopAssetBootstrap";
import { bootstrapWorkbenchRoute } from "./utils/workbenchBootstrap";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource-variable/noto-sans-sc";
import "./styles/shadcn.css";

initThemeFromStorage();
const destroyDocumentScrollbars = mountOverlayScrollbars(document.body);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});
const unbindAuthQueryCache = bindAuthQueryCache(queryClient);
const unbindAuthStorage = bindAuthStorage();
const unbindSettingsHistoryGuard = bindSettingsHistoryGuard();
let desktopBootstrapCleanup: (() => void) | null = null;
let hotDisposed = false;
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    hotDisposed = true;
    desktopBootstrapCleanup?.();
    desktopBootstrapCleanup = null;
    destroyDocumentScrollbars?.();
    unbindAuthQueryCache();
    unbindAuthStorage();
    unbindSettingsHistoryGuard();
  });

void initializeErrorReporting();

async function mountApp(): Promise<void> {
  const bootstrapPromise = bootstrapDesktopAssetTransport()
    .then((result) => {
      if (hotDisposed) {
        result.cleanup();
      } else {
        desktopBootstrapCleanup = result.cleanup;
      }
      return result;
    })
    .catch(() => null);
  let timer: number | undefined;
  try {
    await Promise.race([
      bootstrapPromise,
      new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), 1_500);
      }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
  if (hotDisposed) return;
  bootstrapWorkbenchRoute(queryClient);

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
            <App />
          </BrowserRouter>
        </QueryClientProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

void mountApp();

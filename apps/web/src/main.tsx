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
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    destroyDocumentScrollbars?.();
    unbindAuthQueryCache();
    unbindAuthStorage();
    unbindSettingsHistoryGuard();
  });

void initializeErrorReporting();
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

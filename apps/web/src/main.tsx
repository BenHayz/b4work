import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./lib/theme.ts"; // Keeps following the system and other tabs
import { createQueryClient } from "./lib/queryClient.ts";
import { ToastProvider } from "./lib/toast.tsx";
import { preloadInitialRoute, router } from "./router.tsx";
import { ErrorBoundary } from "./ui/ErrorBoundary.tsx";
import "./index.css";

const queryClient = createQueryClient();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

void preloadInitialRoute()
  .catch(() => {})
  .finally(() => {
    createRoot(rootEl).render(
      <StrictMode>
        <ErrorBoundary label="B4Work">
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <RouterProvider router={router} />
            </ToastProvider>
          </QueryClientProvider>
        </ErrorBoundary>
      </StrictMode>,
    );
  });

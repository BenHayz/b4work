import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DAEMON_PORT } from "@b4work/contracts";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const devTokenPath = resolve(here, "../../.b4work/daemon.token");
const daemonPort = Number(process.env.B4WORK_PORT ?? DEFAULT_DAEMON_PORT);

function readDevToken(): string | null {
  if (process.env.B4WORK_TOKEN?.trim()) {
    return process.env.B4WORK_TOKEN.trim();
  }
  if (existsSync(devTokenPath)) {
    const token = readFileSync(devTokenPath, "utf8").trim();
    if (token) return token;
  }
  return null;
}

const devPort = 5173;
const allowedDevOrigins = new Set([
  `http://localhost:${devPort}`,
  `http://127.0.0.1:${devPort}`,
  `http://[::1]:${devPort}`,
]);

function isTrustedDevProxyRequest(headers: Record<string, string | string[] | undefined>): boolean {
  const secFetchSite =
    typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"].toLowerCase() : "";
  if (secFetchSite === "cross-site" || secFetchSite === "same-site") {
    return false;
  }
  const origin = typeof headers.origin === "string" ? headers.origin : "";
  if (origin && !allowedDevOrigins.has(origin)) {
    return false;
  }
  return true;
}

/** Sends requests on to the daemon, with the token that the installed app gets from a cookie. */
const daemon: ProxyOptions = {
  target: `http://127.0.0.1:${daemonPort}`,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      if (!isTrustedDevProxyRequest(req.headers)) {
        return;
      }
      const token = readDevToken();
      if (token && !proxyReq.getHeader("authorization")) {
        proxyReq.setHeader("Authorization", `Bearer ${token}`);
      }
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    emptyOutDir: true,
    // The page editor is one large file, which only loads when someone opens a text
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/")) {
            return "vendor-react";
          }
          if (id.includes("node_modules/@tanstack/")) {
            return "vendor-tanstack";
          }
          if (id.includes("node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: devPort,
    proxy: { "/api": daemon, "/files": daemon },
  },
});

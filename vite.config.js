import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { attachDirectLineMiddleware } from "./server/directlineMiddleware.js";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");

  return {
    plugins: [
      react(),
      {
        name: "directline-middleware",
        configureServer(server) {
          attachDirectLineMiddleware(server, env);
        },
        configurePreviewServer(server) {
          attachDirectLineMiddleware(server, env);
        },
      },
    ],
    server: {
      port: 5174,
      proxy: {
        "/api/auth": {
          target: "http://localhost:3001",
          changeOrigin: true,
        },
        "/api/sessions": {
          target: "http://localhost:3001",
          changeOrigin: true,
        },
        "/api/admin": {
          target: "http://localhost:3001",
          changeOrigin: true,
        },
        "/api/context": {
          target: "http://localhost:3001",
          changeOrigin: true,
        },
        "/api/telemetry": {
          target: "http://localhost:3001",
          changeOrigin: true,
        },
        "/api": {
          target: env.VITE_BACKEND_URL || "http://localhost:3001",
          changeOrigin: true,
        },
      },
    },
    preview: {
      // Render (and most PaaS hosts) proxy requests through their own
      // domain, so the Host header won't match localhost — allow any host
      // rather than having Vite reject the request as a DNS-rebind attempt.
      allowedHosts: true,
    },
  };
});


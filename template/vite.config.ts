import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { nitro } from "nitro/vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [
    // VIBE_TARGET=vercel builds through Nitro (which detects Vercel's build
    // environment and emits an SSR function); otherwise the app builds/runs
    // for Cloudflare Workers.
    ...(process.env.VIBE_TARGET === "vercel"
      ? [tanstackStart(), nitro()]
      : [cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart()]),
    react(),
  ],
  server: {
    host: true,
    port: 3000,
    // The dev server is reached through the sandbox's public *.vercel.run
    // domain, which Vite would otherwise reject as an unknown host.
    allowedHosts: true,
  },
});

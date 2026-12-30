// Build only the benchmark page. Leave the shipping app's assets untouched.
import { resolve } from "node:path";
import { build } from "vite";

await build({
  root: "apps/desktop",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: resolve(process.argv[2]),
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: resolve("scripts/dashboard-probe.jsx"),
      name: "DashboardProbe",
      formats: ["iife"],
      fileName: () => "dashboard.js",
      cssFileName: "dashboard",
    },
  },
});

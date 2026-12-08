import { defineConfig } from "vite";

export default defineConfig({
  base: "/reader-assets/",
  build: {
    outDir: "../../dist/reader",
    emptyOutDir: true,
    manifest: true,
  },
});

import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  build: {
    target: "es2022",
    outDir: "dist",
    rollupOptions: {
      // `doc.html` is the stand-alone playground for the continuous editor.
      input: { main: "index.html", doc: "doc.html" },
    },
  },
});

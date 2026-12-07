import path from "path";
import { defineConfig } from "vite";

export default defineConfig(() => {
  return {
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "."),
      },
    },
    build: {
      // Modern browsers only: ES modules plus a separate stylesheet, so the CSS
      // starts parsing in parallel instead of arriving after the bundle runs.
      target: "modules",
      // esbuild rejects the "modules" alias for CSS, so name the browser baseline.
      cssTarget: "chrome90",
    },
  };
});

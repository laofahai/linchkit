import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: local("./"),
  base: "/ui/",
  plugins: [react(), tailwind()],
  build: {
    outDir: local("../web/dist"),
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        app: local("./index.html"),
        preview: local("./preview.html"),
        signIn: local("./sign-in.html"),
      },
    },
  },
});

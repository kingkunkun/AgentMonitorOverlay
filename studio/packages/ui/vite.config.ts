import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  base: "./",
  server: { host: "127.0.0.1", port: 47901, strictPort: true },
  // UI entries: Studio (index.html), Notes (notes.html and its document Review), the AMO Reviewer (reviewer.html), and
  // AMO 平台's (platform.html, 2026-10-28), each with only what it needs. tower.html (2026-11-15) is not a program's page:
  // 脉络的楼, which Studio shows in an iframe inside a session (three.js stays out of the workbench's bundle).
  build: { outDir: "dist", emptyOutDir: true, rolldownOptions: { input: { main: "index.html", notes: "notes.html", notesReviewer: "notes-reviewer.html", reviewer: "reviewer.html", platform: "platform.html", tower: "tower.html" } } },
  // The highlight worker loads grammars on demand: ES module workers keep those imports split.
  worker: { format: "es" },
});

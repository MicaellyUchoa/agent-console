import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const BACKEND = process.env.BACKEND_URL ?? "http://localhost:4317";

export default defineConfig({
  plugins: [react()],
  // Pre-bundled explicitly: discovered late, these otherwise need a manual
  // dev-server restart after `npm install` before the page will load.
  optimizeDeps: {
    include: ["react-markdown", "remark-gfm", "remark-breaks"],
  },
  server: {
    // Fixa por padrão, para o link ser sempre o mesmo. Sobrescrita pelo ambiente
    // porque há dois motivos reais para mudá-la: uma porta já ocupada na máquina
    // de quem instalou, e subir uma segunda instância ao lado da que está no ar
    // sem derrubar as sessões vivas dela. O `BACKEND_URL` acima tem de mudar
    // junto, ou o proxy aponta para o servidor errado.
    port: Number(process.env.WEB_PORT ?? 5317),
    proxy: {
      "/api": { target: BACKEND, changeOrigin: true },
      "/ws": { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
});

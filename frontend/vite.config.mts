import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const isAdoExtensionBuild = process.env.VITE_ADO_EXTENSION === 'true';

export default defineConfig({
  base: isAdoExtensionBuild ? './' : '/',
  plugins: [react(), tailwindcss()],
  server: { port: 5173 },
  build: isAdoExtensionBuild
    ? {
        outDir: 'ado-extension/dist',
        emptyOutDir: true,
      }
    : undefined,
});

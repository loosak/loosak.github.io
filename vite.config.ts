import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte()],
  // Pyodide locates its own runtime files at load time; don't pre-bundle it.
  optimizeDeps: { exclude: ['pyodide'] },
  // The REPL worker is a module worker (Pyodide falls back to import() there).
  worker: { format: 'es' },
  // GitHub Pages serves the contents of the deployed dist/ directory.
  base: '/',
})

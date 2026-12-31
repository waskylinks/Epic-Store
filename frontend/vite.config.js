import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  // '' prefix loads non-VITE_ vars; they stay in this config, not in the bundle
  const env = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [react()],

    server: {
      proxy: env.BACKEND_URL
        ? { '/api': { target: env.BACKEND_URL, changeOrigin: true } }
        : undefined,
    },

    test: {
      environment: 'jsdom',
      globals: true,
    },
  }
})
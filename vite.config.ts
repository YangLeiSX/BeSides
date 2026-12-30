import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    watch: {
      ignored: [
        '**/src-tauri/target/**',
        '**/src-tauri/gen/**',
        '**/dist/**',
        '**/node_modules/**',
      ],
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Split the vendor blob so the framework and the markdown/KaTeX stack
        // cache independently of app code. Nothing is lazy here — it only
        // changes how bytes are grouped, not when they load.
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (/[\\/]node_modules[\\/](react|react-dom)[\\/]/.test(id)) return 'vendor-react'
          if (
            /[\\/]node_modules[\\/](react-markdown|remark-gfm|remark-math|remark-cjk-friendly(?:-gfm-strikethrough)?|micromark-extension-cjk-friendly(?:-[a-z-]+)?|rehype-katex|katex)[\\/]/.test(
              id,
            )
          ) {
            return 'vendor-markdown'
          }
          return undefined
        },
      },
    },
  },
})
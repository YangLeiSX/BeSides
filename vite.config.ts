import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Dev-only bridge so the browser Web UI can use the real `.env` before packaging.
 * Values are served to localhost only and never bundled or committed.
 */
function devEnvBridge(): Plugin {
  return {
    name: 'besides-dev-env',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__besides_env', (_req, res) => {
        const candidates = [
          process.env.BESIDES_ENV_PATH,
          resolve(process.cwd(), '.env'),
          resolve(process.cwd(), '..', '.env'),
          'D:\\Sides\\.env',
        ].filter(Boolean) as string[]
        const file = candidates.find((p) => {
          try {
            return readFileSync(p).length > 0
          } catch {
            return false
          }
        })
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        if (!file) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: '未找到 .env（可用 BESIDES_ENV_PATH 指定）' }))
          return
        }
        const map: Record<string, string> = {}
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
          const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/)
          if (m) map[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
        }
        res.statusCode = 200
        res.end(JSON.stringify(map))
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), devEnvBridge()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/target/**', '**/dist/**', '**/node_modules/**'] },
  },
})

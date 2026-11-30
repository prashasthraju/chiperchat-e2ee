import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { defineConfig } from 'vite'

const backend = process.env.BACKEND_URL ?? 'http://localhost:3000'

// https://vite.dev/config/
export default defineConfig({
  // Self-signed certificate: browsers only expose Web Crypto (needed by the
  // key store) on https or localhost, so LAN access must be https.
  plugins: [react(), basicSsl()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    // The page and the API share one origin, so other devices only need this
    // port. xfwd lets the server's rate limiter see the real client address.
    proxy: {
      '/api': { target: backend, xfwd: true },
      '/socket.io': { target: backend, ws: true, xfwd: true },
    },
  },
})

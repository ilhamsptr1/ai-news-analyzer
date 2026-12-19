import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cloudflare } from '@cloudflare/vite-plugin'

const isCapacitorBuild =
  process.env.CAPACITOR_BUILD === 'true' || process.argv.includes('--base=./')

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    ...(!isCapacitorBuild ? [cloudflare()] : []),
  ],
  base: isCapacitorBuild ? './' : '/',
})

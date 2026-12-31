import { routes, type VercelConfig } from '@vercel/config/v1'

// Set BACKEND_URL in Vercel: Project Settings > Environment Variables
const backendUrl = process.env.BACKEND_URL?.replace(/\/+$/, '')

if (!backendUrl) {
  throw new Error('BACKEND_URL is not set')
}

export const config: VercelConfig = {
  framework: 'vite',
  buildCommand: 'npm run build',
  outputDirectory: 'dist',
  rewrites: [
    // Order matters: API proxy first, SPA fallback last
    routes.rewrite('/api/:path*', `${backendUrl}/api/:path*`),
    routes.rewrite('/(.*)', '/index.html'),
  ],
}
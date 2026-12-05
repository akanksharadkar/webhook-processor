import type { NextConfig } from 'next';

// The browser talks to /api/*; Next proxies to the backend over the compose network.
const API = process.env.API_INTERNAL_URL ?? 'http://api:3000';

const config: NextConfig = {
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API}/:path*` }];
  },
};
export default config;

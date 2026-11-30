import type { NextConfig } from 'next';

// Headers that apply to every response. The page Content-Security-Policy is
// set per request in proxy.ts because it carries a fresh nonce; API routes get
// a static deny-everything CSP below because they never render HTML.
// ASVS 5.0: 3.4.1 (HSTS), 3.4.4 (nosniff), 3.4.5 (Referrer-Policy),
// 3.4.6 (frame-ancestors), 3.4.8 (COOP), 13.4.6 (no version disclosure).
const common = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [
      { source: '/:path*', headers: common },
      {
        source: '/api/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "default-src 'none'; frame-ancestors 'none'" },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ];
  },
};

export default nextConfig;

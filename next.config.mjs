import { withPayload } from '@payloadcms/next/withPayload'

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Allow local mobile testing via LAN IP (prevents Next.js blocking dev HMR from phone)
  allowedDevOrigins: [
    'localhost:3000',
    '127.0.0.1:3000',
    '10.*',
    '10.236.32.224',
    '10.236.32.224:3000',
    '192.168.1.*',
    '192.168.1.8',
    '192.168.1.8:3000',
    '192.168.1.3',
    '192.168.1.3:3000',
  ],
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: '**' },
      { protocol: 'http', hostname: '**' },
    ],
  },
  experimental: {
    // Server Actions reject bodies over 1MB by default, which blocked the military-discount ID photo
    // upload. 4mb stays under Vercel's ~4.5 MB request limit.
    serverActions: { bodySizeLimit: '4mb' },
    // The storefront and the Payload admin each have their own root layout
    // (`app/(frontend)` and `app/(payload)`), so Next has no single layout to
    // build a site-wide 404 from and would serve its bare built-in page for an
    // unmatched URL. This enables `app/global-not-found.tsx`, which keeps the
    // branded 404. Route-level `notFound()` is unaffected.
    globalNotFound: true,
  },
  async redirects() {
    return [
      // Canonicalise the hostname: www -> apex, permanently, preserving the path.
      // Both hosts previously answered 200 independently, which made every page a
      // duplicate across two hostnames. Scoped with `has: host` so it only ever
      // fires for www and cannot affect the apex or the Railway domain.
      //
      // The Railway hostname is deliberately NOT redirected here. It must keep
      // serving its own `Disallow: /` robots.txt, which a 301 to the apex would
      // replace with the apex's `Allow: /` — handing a crawler permission under
      // the wrong hostname. Being non-indexable and canonicalised to the apex is
      // the correct treatment for it.
      // `statusCode: 301` rather than `permanent: true`: the latter emits 308,
      // which preserves the request method. 301 is what was specified and is
      // the status every crawler and SEO tool understands without question.
      // The two options are mutually exclusive.
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'www.aminobased.com' }],
        destination: 'https://aminobased.com/:path*',
        statusCode: 301,
      },
      {
        source: '/calculator',
        destination: '/peptide-calculator',
        permanent: false,
      },
      {
        source: '/calc',
        destination: '/peptide-calculator',
        permanent: false,
      },
      {
        source: '/terms-of-service',
        destination: '/terms-and-conditions',
        permanent: true,
      },
      {
        source: '/terms',
        destination: '/terms-and-conditions',
        permanent: true,
      },
      {
        source: '/privacy',
        destination: '/privacy-policy',
        permanent: true,
      },
      {
        source: '/refunds',
        destination: '/refund-policy',
        permanent: true,
      },
      {
        source: '/shipping',
        destination: '/shipping-policy',
        permanent: true,
      },
    ]
  },
  async headers() {
    return [
      {
        // Applies site-wide, including /pb-console and the API routes.
        source: '/:path*',
        headers: [
          // Prevents this site from being embedded in a hidden/disguised iframe on another
          // site (clickjacking) — no legitimate reason for aminobased.com pages,
          // including the admin panel, to be framed by a third-party origin.
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          // Stops browsers from MIME-sniffing a response into executing as a different
          // content type than declared (e.g. treating an uploaded image as JS).
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // Only send the origin (not the full URL/path/query) as a Referer header to other
          // sites — avoids leaking order IDs, tokens, etc. that might appear in the URL.
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // Force HTTPS for a year, including subdomains, once a browser has seen this once.
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          // Explicitly deny access to sensitive browser APIs this site never uses.
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
      {
        // The order-access token exchange. Its own URL carries the one-time
        // access JWT in `?t=`, so this is the one route that must send NO
        // referrer at all rather than the origin.
        //
        // This has to live here, not in the route handler. A matching entry in
        // this config is applied after the handler runs and replaces what the
        // handler set for the same key, so the handler's
        // `headers.set('Referrer-Policy', 'no-referrer')` never reached the
        // client — the response carried the site-wide
        // `strict-origin-when-cross-origin` instead. Verified against the real
        // HTTP response, not just the in-memory NextResponse.
        //
        // This entry must stay AFTER the site-wide `/:path*` block: for two
        // entries that match the same request and set the same key, the later
        // one wins. Only Referrer-Policy is listed, so every other security
        // header from the block above still applies to this route.
        source: '/order-confirmation/:id/access',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
    ]
  },
}

export default withPayload(nextConfig)

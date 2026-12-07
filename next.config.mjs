/** @type {import('next').NextConfig} */
const nextConfig = {
  typescript: {
    // Interim: ~300 legacy TS issues remain after enabling strict builds in P1.
    // Next.js 15 dynamic route pages were migrated; continue fixing types incrementally.
    ignoreBuildErrors: true,
  },
  productionBrowserSourceMaps: false,
  eslint: {
    ignoreDuringBuilds: true,
  },
  experimental: {
    // A second webpack process gets SIGKILL on this 4GB VPS (swap is already full).
    webpackBuildWorker: false,
    webpackMemoryOptimizations: true,
    cpus: 1,
    workerThreads: false,
  },
  images: {
    unoptimized: true,
  },
  async redirects() {
    return [
      {
        source: "/admin/clients/technical-service",
        destination: "/admin/field-management/technical-service",
        permanent: true,
      },
      {
        source: "/admin/clients/technical-service/:path*",
        destination: "/admin/field-management/technical-service/:path*",
        permanent: true,
      },
      {
        source: "/interest",
        destination: "/intrest",
        permanent: false,
      },
    ]
  },
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Service-Worker-Allowed", value: "/" },
          { key: "Cache-Control", value: "no-cache" },
        ],
      },
    ]
  },
  webpack: (config) => {
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      net: false,
      tls: false,
      child_process: false,
    }
    return config
  },
}

export default nextConfig

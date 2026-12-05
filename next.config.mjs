/** @type {import('next').NextConfig} */
const isStaticExport = process.env.STATIC_EXPORT === "1";
const nextConfig = {
  // Static export for GitHub Pages (STATIC_EXPORT=1); server build (Vercel) keeps /api/phoenix.
  ...(isStaticExport ? { output: "export", basePath: process.env.NEXT_PUBLIC_BASE_PATH || "" } : {}),
  webpack: (config) => {
    config.resolve.fallback = { ...config.resolve.fallback, fs: false, net: false, tls: false };
    return config;
  },
};
export default nextConfig;

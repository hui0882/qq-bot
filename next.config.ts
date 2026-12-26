import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 将 QQ 官方机器人 SDK 保留为服务端外部依赖，避免打包 axios/log4js 等 CJS 依赖
  serverExternalPackages: ['qq-official-bot'],
  // Exclude data directory from compilation
  webpack: (config) => {
    config.watchOptions = {
      ...config.watchOptions,
      ignored: ['**/data/**'],
    };
    return config;
  },
};

export default nextConfig;

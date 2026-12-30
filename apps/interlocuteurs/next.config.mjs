import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  outputFileTracingRoot: path.join(__dirname),
  // Ship the static ffmpeg binary with API routes (published host has no apt ffmpeg).
  serverExternalPackages: ["@electric-sql/pglite"],
  outputFileTracingIncludes: {
    "/api/diarize-audio": ["./models/*.onnx", "./node_modules/onnxruntime-web/dist/ort.node.min.js", "./node_modules/onnxruntime-common/package.json", "./node_modules/onnxruntime-common/dist/cjs/**/*", "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", "./node_modules/@ffmpeg-installer/*/ffmpeg", "./node_modules/@ffmpeg-installer/*/package.json", "./migrations/**/*"],
    "/api/decoupe": ["./node_modules/@ffmpeg-installer/*/ffmpeg", "./node_modules/@ffmpeg-installer/*/package.json", "./migrations/**/*"],
    "/api/status": ["./node_modules/@ffmpeg-installer/*/ffmpeg", "./node_modules/@ffmpeg-installer/*/package.json", "./migrations/**/*"],
  },
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
};

export default nextConfig;

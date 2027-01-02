import { defineConfig } from 'vitest/config';

export default defineConfig({
  // 相对资源路径，便于直接部署到 GitHub Pages 子路径（如 /ember-corridor/）
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
  build: {
    target: 'es2022',
    // 合并所有动态分包为单个 JS：跨网访问 GitHub Pages 时避免上百次小请求导致 VR 端长时间黑屏
    chunkSizeWarningLimit: 3000,
    rolldownOptions: {
      output: {
        codeSplitting: false,
      },
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
  },
});

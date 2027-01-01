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
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
  },
});

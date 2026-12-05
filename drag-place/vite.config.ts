import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { upstreamDataPlugin } from './scripts/upstreamPresets';

// このフォルダはフォークしたリポジトリの中にあり、1つ上が上流（本家）のファイル一式
const upstreamDir = path.resolve(__dirname, '..');

// GitHub Pages のサブパス配信に対応するため BASE_PATH で base を変えられるようにする
export default defineConfig({
  base: process.env.BASE_PATH ?? '/',
  plugins: [react(), upstreamDataPlugin(upstreamDir)],
  resolve: {
    alias: { '@upstream': upstreamDir },
  },
  server: { host: true, fs: { allow: [upstreamDir] } },
});

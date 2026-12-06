import path from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  clearScreen: false,
  assetsInclude: ['**/*.glb'],
  build: {
    // Ensure compatibility with macOS 10.15 Catalina WKWebView (Safari 13-15) and Win7 WebView2 109
    target: ['safari13', 'chrome90'],
    // Keep binary audio/webp/json assets as clean files instead of +33% Base64 data URIs in JS chunks
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        menu: path.resolve(__dirname, 'menu.html'),
        obs: path.resolve(__dirname, 'obs.html'),
        room: path.resolve(__dirname, 'room.html'),
        roomPet: path.resolve(__dirname, 'room-pet.html'),
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    proxy: { '/rooms': { target: 'ws://127.0.0.1:4174', ws: true } },
    watch: {
      ignored: [
        '**/src-tauri/**',
        '**/.worktrees/**',
        '**/dist/**',
        '**/dist-web/**',
        '**/android/**',
        '**/website/**',
        '**/docs/**',
      ],
    },
  },
});

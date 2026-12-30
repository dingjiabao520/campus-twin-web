import { defineConfig } from 'vite';

// GitHub Pages 项目页部署在 /<repo>/ 子路径：由 CI 通过 VITE_BASE 注入；本地缺省为根路径
const rawBase = String(process.env.VITE_BASE ?? '/').trim() || '/';
const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;

export default defineConfig({
  base,
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 4096,
  },
  // IFC Worker 内部动态 import web-ifc（WASM 加载器），需使用 ES module worker 以支持代码分割
  worker: {
    format: 'es',
  },
});

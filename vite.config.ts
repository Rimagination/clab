import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    // 只监听回环：开发态下 Vite 会把 /api 原样代理进后端，绑 0.0.0.0 等于
    // 把整张未鉴权的 API（/api/chat、/api/fs、/api/verify/run）开放给局域网。
    // allowedHosts 也不再全放行，避免 Host 头校验被绕过（DNS rebinding）。
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        // 用 127.0.0.1 而不是 localhost：后端现在只绑回环地址（见 server/index.ts
        // 里 HOST 的注释，绑 0.0.0.0 会让 Windows 防火墙每次启动都弹窗）。
        // localhost 可能先解析到 ::1，代理会先吃一次连接失败再回退 —— 写死
        // 字面量地址，两条链路（前端加载、开发态代理）指同一个地址。
        target: 'http://127.0.0.1:3000',
        changeOrigin: true
      }
    }
  },
  css: {
    preprocessorOptions: {
      less: {
        javascriptEnabled: true
      }
    }
  },
  build: {
    // 聊天与扩展审阅在同一入口加载，避免运行中的窗口在更新后请求旧聊天脚本。
    // 远程页面和 PDF 等独立功能仍按需加载。
    rollupOptions: {
      input: { index: 'index.html', monitor: 'monitor.html' },
      output: {
        /**
         * 只把 React 运行时单独拆出来，其余全部交给 Rollup 自动决定。
         *
         * 为什么不再硬分 vendor-tdesign / vendor-chat / vendor-misc：
         * 试过按库名硬分，结果 `vendor-chat` 与 `vendor-misc` **互相 import**
         * （tdesign 的 web-components 系和 chat 系共享 babel runtime / lodash
         * 等模块），Rollup 明确警告 `Circular chunk`。循环一旦形成，两个
         * chunk 只能一起加载 —— 分包不但没省流量，反而把本可懒加载的
         * cherry-markdown（1.4 MB）也钉死在首屏。
         *
         * 自动拆分的优势正在这里：它知道哪些模块是共享的、哪些是某个
         * 动态 import 独占的，会自己算归属，不会造出环。
         *
         * React 单独拆是安全的 —— 它是依赖树的叶子，只被引用、不引用别人。
         */
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          const p = id.replace(/\\/g, '/');
          if (
            p.includes('/react-dom/') ||
            p.includes('/react/') ||
            p.includes('/scheduler/') ||
            p.includes('react-router')
          ) {
            return 'vendor-react';
          }
          return undefined;
        }
      }
    },
    // 单个 vendor 仍在 500 kB 量级是合理的（tdesign 本身就大），
    // 把阈值提到 700 kB，避免真出问题时被噪音淹没
    chunkSizeWarningLimit: 700
  }
});

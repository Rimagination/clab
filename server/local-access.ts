import type { RequestHandler } from 'express';
import { localAddress } from './remote-boundary.js';

export function localBindAddress(host = '127.0.0.1') {
  if (host === 'localhost' || !host) return '127.0.0.1';
  if (host === '127.0.0.1' || host === '::1') return host;
  throw new Error('Clab 主服务仅允许回环地址。请在远程访问设置中配置独立的配对入口。');
}

// The Vite dev proxy rewrites Host. Browser requests to a different port
// must not acquire management privileges just because both hosts are local.
export const localManagement: RequestHandler = (req, res, next) => {
  const origin = req.get('origin');
  const host = req.get('host') ?? '';
  const dev = process.env.NODE_ENV !== 'production' && !process.env.CLAB_LOCAL_TOKEN &&
    !process.env.CLAB_WEB_DIR && /^http:\/\/(?:localhost|127\.0\.0\.1):5173$/.test(origin ?? '');
  res.set('Cache-Control', 'no-store');
  if (!localAddress(req.socket.remoteAddress) || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host) ||
      (origin !== undefined && origin !== 'http://' + host && !dev) ||
      ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site') ?? '')) {
    res.status(403).json({ error: '请在原主机管理远程访问。' });
    return;
  }
  next();
};


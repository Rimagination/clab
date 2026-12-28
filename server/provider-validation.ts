export function field(value: unknown, label: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(label + '无效。');
  return value.trim();
}

export function endpoint(value: unknown) {
  let url: URL;
  try { url = new URL(field(value, '接入地址', 2048)); } catch { throw new Error('请填写完整的接入地址。'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.search || url.hash || url.username || url.password)
    throw new Error('接入地址须使用 HTTPS 或本机 HTTP，且不能包含账号或查询参数。');
  return url.href.replace(/\/+$/, '');
}

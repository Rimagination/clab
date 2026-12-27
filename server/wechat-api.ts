import { randomBytes, randomUUID } from 'node:crypto';

export const WECHAT_ORIGIN = 'https://ilinkai.weixin.qq.com';
const version = '3.0.1';

export type WechatAccount = { botId: string; userId: string; token: string; origin: string };
export type WechatMessage = {
  seq?: number;
  message_id?: number | string;
  client_id?: string;
  from_user_id?: string;
  group_id?: string;
  message_type?: number;
  create_time_ms?: number;
  context_token?: string;
  item_list?: Array<{ type: number; text_item?: { text?: string } }>;
};

// Some QR authorizations switch data centers. Keep credentials on Tencent's WeChat hosts.
export function wechatOrigin(value: string) {
  const url = new URL(value.includes('://') ? value : `https://${value}`);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.weixin.qq.com') || url.username || url.password ||
      url.port || url.pathname !== '/' || url.search || url.hash) throw new Error('微信返回了无法使用的服务地址。');
  return url.origin;
}

export function createWechatApi(request: typeof fetch = fetch) {
  async function call<T>(origin: string, path: string, signal: AbortSignal, timeout: number, body?: object, token?: string) {
    const headers = new Headers({ 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x030001) });
    if (body) {
      headers.set('Content-Type', 'application/json');
      headers.set('AuthorizationType', 'ilink_bot_token');
      headers.set('X-WECHAT-UIN', Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'));
    }
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await request(new URL(`/ilink/bot/${path}`, wechatOrigin(origin)), {
      method: body ? 'POST' : 'GET', headers, redirect: 'error',
      body: body ? JSON.stringify(token ? { ...body, base_info: { channel_version: `${version}/clab`, bot_agent: 'Clab' } } : body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (!response.ok) throw Object.assign(new Error(`微信服务请求失败（HTTP ${response.status}）。`), { status: response.status });
    return await response.json() as T;
  }

  return {
    qr: (signal: AbortSignal) => call<{ qrcode?: string; qrcode_img_content?: string }>(
      WECHAT_ORIGIN, 'get_bot_qrcode?bot_type=3', signal, 12_000, { local_token_list: [] }),
    login: (origin: string, qrcode: string, signal: AbortSignal, pin?: string) => {
      const query = new URLSearchParams({ qrcode });
      if (pin) query.set('verify_code', pin);
      return call<{ status?: string; redirect_host?: string; bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string }>(
        origin, `get_qrcode_status?${query}`, signal, 36_000);
    },
    updates: (account: WechatAccount, cursor: string, signal: AbortSignal) =>
      call<{ ret?: number; errcode?: number; msgs?: WechatMessage[]; get_updates_buf?: string }>(
        account.origin, 'getupdates', signal, 39_000, { get_updates_buf: cursor }, account.token),
    send: async (account: WechatAccount, context: string, text: string, signal: AbortSignal, messageId: string = randomUUID()) => {
      const payload = { msg: {
        from_user_id: '', to_user_id: account.userId, client_id: `clab-${messageId}`, message_type: 2, message_state: 2,
        context_token: context, item_list: [{ type: 1, text_item: { text } }],
      } };
      const send = () => call<{ ret?: number; errcode?: number }>(account.origin, 'sendmessage', signal, 12_000, payload, account.token);
      const result = await send().catch(error => {
        if (!signal.aborted && (error instanceof TypeError || error?.name === 'TimeoutError' || error?.status === 429 || error?.status >= 500)) {
          return send();
        }
        throw error;
      });
      if (result.ret || result.errcode) {
        const code = Number(result.errcode || result.ret);
        throw new Error(`微信未确认送达（${Number.isFinite(code) ? code : 'unknown'}）。`);
      }
    },
  };
}

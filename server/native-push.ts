import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:http2';
import type { MobileInbox } from '../shared/mobile-review.js';

// Only a paired native client may register. Neither a provider URL nor the
// content of an alert is ever chosen by a client.
export type NativeTarget = { platform: 'ios' | 'android'; token: string; binding: string };
export type PushResult = 'sent' | 'expired' | 'retry';
export type NativeDeliver = (target: NativeTarget, active: () => boolean) => Promise<PushResult>;
export type NativeProviders = Partial<Record<NativeTarget['platform'], NativeDeliver>>;

export function nativeTarget(value: unknown): NativeTarget | undefined {
  const { platform, token, binding } = (value ?? {}) as Partial<NativeTarget>;
  if (typeof token !== 'string' || typeof binding !== 'string' || !/^[0-9a-f]{32}$/.test(binding)) return;
  if (platform === 'ios' && /^(?:[0-9a-f]{2}){16,128}$/.test(token)) return { platform, token, binding };
  if (platform === 'android' && /^[a-zA-Z0-9_:.~-]{32,2048}$/.test(token)) return { platform, token, binding };
}

function jwt(header: object, claims: object, key: KeyObject) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = encode(header) + '.' + encode(claims);
  return data + '.' + sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

const title = 'Clab';
const body = '有新的待处理事项，打开后查看。';

function apple(key: KeyObject, team: string, kid: string, topic: string, sandbox: boolean): NativeDeliver {
  const origin = sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  let issued = 0, bearer = '';
  return async ({ binding, token }, active) => {
    const now = Math.floor(Date.now() / 1000);
    if (!bearer || now - issued >= 2400) {
      bearer = jwt({ alg: 'ES256', kid }, { iss: team, iat: now }, key);
      issued = now;
    }
    return new Promise<PushResult>(resolve => {
      const client = connect(origin);
      const timeout = setTimeout(() => finish('retry'), 8000);
      function finish(result: PushResult) {
        clearTimeout(timeout);
        resolve(result);
        client.destroy();
      }
      client.once('error', () => finish('retry'));
      client.once('connect', () => {
        // A peer may close a new HTTP/2 session before the first stream opens.
        try { send(); } catch { finish('retry'); }
      });
      function send() {
        if (!active()) return finish('retry');
        const request = client.request({
          ':method': 'POST', ':path': '/3/device/' + token, authorization: 'bearer ' + bearer,
          'apns-topic': topic, 'apns-push-type': 'alert', 'apns-priority': '10',
          'apns-expiration': String(now + 90), 'apns-collapse-id': binding,
        });
        let status = 0, response = '';
        request.setEncoding('utf8');
        request.on('response', headers => { status = Number(headers[':status']); });
        request.on('data', chunk => { response += chunk; });
        request.once('error', () => finish('retry'));
        request.once('end', () => finish(status === 200 ? 'sent' :
          status === 410 || (status === 400 && /"BadDeviceToken"/.test(response)) ? 'expired' : 'retry'));
        request.end(JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': binding }, binding }));
      }
    });
  };
}

function google(key: KeyObject, email: string, project: string): NativeDeliver {
  const auth = 'https://oauth2.googleapis.com/token';
  let access = '', until = 0, pending: Promise<void> | undefined;
  async function refresh() {
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt({ alg: 'RS256', typ: 'JWT' }, {
      iss: email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: auth, iat: now, exp: now + 3600,
    }, key);
    const response = await fetch(auth, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const data = await response.json() as { access_token?: string; expires_in?: number };
    if (!response.ok || !data.access_token) throw new Error('FCM authorization failed');
    access = data.access_token;
    until = Date.now() + (Math.min(3600, data.expires_in ?? 3600) - 90) * 1000;
  }
  return async ({ token, binding }, active) => {
    if (Date.now() >= until) await (pending ??= refresh().finally(() => { pending = undefined; }));
    if (!active()) return 'retry';
    const res = await fetch('https://fcm.googleapis.com/v1/projects/' + project + '/messages:send', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, data: { binding },
        android: { priority: 'high', ttl: '90s', collapse_key: binding } } }),
    });
    const result = await res.text();
    if (res.status === 401) until = 0;
    if (res.ok) return 'sent';
    return res.status === 404 && /"UNREGISTERED"/.test(result) ? 'expired' : 'retry';
  };
}

export function configuredNativePush(env = process.env): NativeProviders {
  const providers: NativeProviders = {};
  const { CLAB_APNS_KEY_FILE: file, CLAB_APNS_KEY_ID: kid, CLAB_APNS_TEAM_ID: team,
    CLAB_APNS_BUNDLE_ID: topic, CLAB_FCM_SERVICE_ACCOUNT: account } = env;
  if (file) {
    try {
      const key = createPrivateKey(readFileSync(file));
      if (!kid || !team || !topic || !/^[A-Z0-9]{10}$/.test(kid) || !/^[A-Z0-9]{10}$/.test(team)
        || !/^[a-zA-Z0-9.-]{3,255}$/.test(topic) || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error();
      providers.ios = apple(key, team, kid, topic, env.CLAB_APNS_SANDBOX === '1');
    } catch { console.warn('[Clab] APNs 配置不可用，已保留系统后台刷新。'); }
  }
  if (account) {
    try {
      const data = JSON.parse(readFileSync(account, 'utf8'));
      const key = createPrivateKey(data.private_key);
      if (key.asymmetricKeyType !== 'rsa' || typeof data.client_email !== 'string' ||
        !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(data.project_id)) throw Error();
      providers.android = google(key, data.client_email, data.project_id);
    } catch { console.warn('[Clab] FCM 配置不可用，已保留系统后台刷新。'); }
  }
  return providers;
}

// Counts alone lose replacements: approving one item while another arrives
// must still notify. These keys stay entirely on the host.
export function attentionKeys(inbox: MobileInbox) {
  return new Set([
    ...inbox.permissions.map(p => JSON.stringify(['permission', p.sessionId, p.requestId])),
    ...inbox.research.map(r => JSON.stringify(['decision', r.sessionId, r.decision.id])),
    ...(inbox.work ?? []).map(w => JSON.stringify([w.kind, w.sessionId, w.id])),
    ...(inbox.projectTasks ?? []).map(t => JSON.stringify(['project', t.id, t.status])),
  ]);
}

type Device = { id: string; expiresAt: number; reviewOnly?: boolean; push?: NativeTarget };

export function nativeNotifier(providers: NativeProviders, devices: () => Device[],
  inbox: () => MobileInbox, expired: (id: string, target: NativeTarget) => void) {
  const seen = new Map<string, { target: NativeTarget; keys: Set<string>; failures: number; next: number }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  const live = () => devices().filter(d => d.reviewOnly && d.expiresAt > Date.now() && d.push && providers[d.push.platform]);
  async function poll() {
    if (running) return;
    running = true;
    try {
      const current = live();
      for (const id of seen.keys()) if (!current.some(d => d.id === id)) seen.delete(id);
      if (!current.length) { stop(); return; }
      const keys = attentionKeys(inbox());
      await Promise.all(current.map(async device => {
        const target = device.push!;
        const state = seen.get(device.id);
        if (!state || state.target !== target || ![...keys].some(key => !state.keys.has(key))) {
          seen.set(device.id, { target, keys, failures: 0, next: 0 });
          return;
        }
        if (state.next > Date.now()) return;
        const active = () => seen.get(device.id) === state && live().some(d => d.id === device.id && d.push === target);
        const result = await providers[target.platform]!(target, active).catch(() => 'retry' as const);
        if (!active()) return;
        if (result === 'expired') { expired(device.id, target); seen.delete(device.id); }
        else if (result === 'sent') seen.set(device.id, { target, keys, failures: 0, next: 0 });
        else state.next = Date.now() + Math.min(120000, 2500 * 2 ** ++state.failures);
      }));
    } finally { running = false; }
  }
  function stop() {
    clearInterval(timer);
    timer = undefined;
    seen.clear();
  }
  function sync() {
    const current = live();
    if (!current.length) return stop();
    // A slow provider may still be sending to another device. Take a baseline
    // at subscription time so a new request during that send is not lost.
    if (running) {
      const keys = attentionKeys(inbox());
      for (const { id, push } of current) {
        if (push && seen.get(id)?.target !== push) {
          seen.set(id, { target: push, keys, failures: 0, next: 0 });
        }
      }
    }
    const tick = () => void poll().catch(() => {});
    tick();
    timer ??= setInterval(tick, 1500).unref();
  }
  return { sync, stop, poll };
}

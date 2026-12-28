// node --import tsx scripts/verify-native-push.mjs
// Both transport boundaries are fakes. No device registration, keys or network required.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'clab-push-fixture-'));
const originalFetch = globalThis.fetch, originalConnect = http2.connect;
let status = 200, nowActive = true;
const messages = [];
let grants = 0;
globalThis.fetch = async (url, options) => {
  if (url === 'https://oauth2.googleapis.com/token') {
    grants++;
    assert.equal(options.body.get('assertion').split('.').length, 3);
    return Response.json({ access_token: 'local-test', expires_in: 3600 });
  }
  assert.equal(url, 'https://fcm.googleapis.com/v1/projects/clab-fixture/messages:send');
  assert.equal(options.headers.Authorization, 'Bearer local-test');
  messages.push(JSON.parse(options.body).message);
  return Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status });
};
http2.connect = origin => {
  assert.equal(origin, 'https://api.sandbox.push.apple.com');
  const session = new EventEmitter();
  session.destroy = () => {};
  session.request = headers => {
    assert.equal(headers['apns-topic'], 'work.clab.ios');
    assert.equal(headers['apns-push-type'], 'alert');
    assert.match(headers.authorization, /^bearer [^.]+\.[^.]+\.[^.]+$/);
    const stream = new EventEmitter();
    stream.setEncoding = () => {};
    stream.end = body => {
      messages.push(JSON.parse(body));
      stream.emit('response', { ':status': status });
      stream.emit('end');
    };
    return stream;
  };
  queueMicrotask(() => session.emit('connect'));
  return session;
};
syncBuiltinESMExports();
try {
  const { nativeNotifier, nativeTarget, configuredNativePush } = await import('../server/native-push.ts');
  const env = { CLAB_APNS_KEY_FILE: join(root, 'apple.p8'), CLAB_APNS_KEY_ID: 'ABCDEFGHIJ',
    CLAB_APNS_TEAM_ID: '0123456789', CLAB_APNS_BUNDLE_ID: 'work.clab.ios', CLAB_APNS_SANDBOX: '1',
    CLAB_FCM_SERVICE_ACCOUNT: join(root, 'google.json') };
  const pem = key => key.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(env.CLAB_APNS_KEY_FILE, pem(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey));
  writeFileSync(env.CLAB_FCM_SERVICE_ACCOUNT, JSON.stringify({ project_id: 'clab-fixture', client_email: 'fixture@example.invalid',
    private_key: pem(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey) }));
  const providers = configuredNativePush(env);
  const devices = ['ios', 'android'].map((platform, n) => ({ id: platform, reviewOnly: true, expiresAt: Date.now() + 60000,
    push: nativeTarget({ platform, token: 'a'.repeat(64), binding: String(n).repeat(32) }) }));
  assert.equal(nativeTarget({ ...devices[0].push, token: 'bad' }), undefined);
  const active = () => nowActive;
  let pending = 'first';
  const inbox = () => ({ permissions: [{ sessionId: 'private name', requestId: pending, inputSummary: 'private command' }],
    count: 1, research: [] });
  const notifier = nativeNotifier(providers, () => devices, inbox, () => assert.fail('unexpected expiry'));
  await notifier.poll();
  assert.equal(messages.length, 0, 'old requests stay quiet');
  pending = 'replacement';
  await Promise.all([notifier.poll(), notifier.poll()]);
  await notifier.poll();
  assert.equal(messages.length, 2, 'one per device despite equal counts');
  assert.equal(grants, 1);
  const android = messages.find(message => message.android);
  assert.deepEqual(android.data, { binding: devices[1].push.binding });
  const ios = messages.find(message => message.aps);
  assert.equal(ios.binding, devices[0].push.binding);
  assert.doesNotMatch(JSON.stringify(messages), /private|replacement/);
  nowActive = false;
  for (const device of devices) assert.equal(await providers[device.id](device.push, active), 'retry');
  assert.equal(messages.length, 2, 'recheck before transmitting');
  nowActive = true;
  status = 503;
  for (const device of devices) assert.equal(await providers[device.id](device.push, active), 'retry');
  status = 410;
  assert.equal(await providers.ios(devices[0].push, active), 'expired');
  status = 404;
  assert.equal(await providers.android(devices[1].push, active), 'expired');
  assert.equal(grants, 1, 'reuses credentials');
  notifier.stop();
  // Register a second phone while APNs is still waiting to complete a send.
  const watching = [devices[0]], arrivals = [];
  let release;
  const slow = nativeNotifier({
    ios: async () => new Promise(resolve => { release = () => resolve('sent'); }),
    android: async target => { arrivals.push(target.binding); return 'sent'; },
  }, () => watching, inbox, () => assert.fail('unexpected expiry'));
  await slow.poll();
  pending = 'in-flight';
  const firstSend = slow.poll();
  watching.push(devices[1]);
  slow.sync();
  pending = 'after-registration';
  release();
  await firstSend;
  const nextSend = slow.poll();
  release();
  await nextSend;
  slow.stop();
  assert.deepEqual(arrivals, [devices[1].push.binding]);
  console.log('PASS APNs and FCM transports, private payloads, equal-count replacements, revocation, retry and expiration');
} finally {
  http2.connect = originalConnect;
  globalThis.fetch = originalFetch;
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true });
}

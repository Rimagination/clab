self.addEventListener('push', event => {
  let hostId;
  try { hostId = event.data?.json().hostId; } catch { /* Old or empty message. */ }
  event.waitUntil(self.registration.showNotification('Clab 有待处理事项', {
    body: '打开 Clab，查看原主机需要你处理的事项。',
    icon: '/app-icon.png',
    tag: /^[a-f0-9]{32}$/.test(hostId ?? '') ? 'clab-attention-' + hostId : 'clab-attention',
    data: { hostId },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL('/', self.location.origin);
  const host = event.notification.data?.hostId;
  if (/^[a-f0-9]{32}$/.test(host ?? '')) url.searchParams.set('host', host);
  url.searchParams.set('attention', '1');
  event.waitUntil(self.clients.openWindow(url.href));
});

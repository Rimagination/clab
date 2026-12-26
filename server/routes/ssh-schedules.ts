import type { Express } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { SSH_SCHEDULE_API, type RemoteScheduleInbox } from '../../shared/schedule.js';
import type { registerSshHosts } from '../ssh-hosts.js';

const identifier = /^[a-f0-9-]{36}$/;
const remoteRoute = /^\/(?:targets|preview|sched-[a-f0-9]{8}(?:\/run|\/runs\/[a-f0-9-]{36}\/(?:resume|artifacts\/[a-f0-9-]{36}))?)$/;

export function registerSshScheduleRoutes(app: Express, ssh: ReturnType<typeof registerSshHosts>) {
  app.get(SSH_SCHEDULE_API + '/hosts', (_req, res) => {
    try { res.json({ hosts: ssh.scheduleHosts() }); }
    catch { res.status(503).json({ error: '无法读取 SSH 主机列表。' }); }
  });

  app.get(SSH_SCHEDULE_API + '/inbox', async (_req, res) => {
    try {
      const enrolled = ssh.scheduleHosts().filter(host => host.scheduleHost);
      const hosts = await Promise.all(enrolled.map(async ({ id, name }): Promise<RemoteScheduleInbox> => {
        const base = { hostId: id, hostName: name, items: [] };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const status = ssh.requestScheduleHost(id, '/api/schedules/attention').then(async response => {
          if (response.status === 404) return { ...base, error: '请将主机上的 Clab 工作区服务更新到支持远程定时的版本。' };
          if (!response.ok) throw new Error();
          const body = await response.json() as { items?: RemoteScheduleInbox['items'] };
          return { ...base, items: Array.isArray(body.items) ? body.items : [] };
        }).catch(() => ({ ...base, error: '暂时连不上这台主机。重新连接后会显示运行记录。' }));
        try {
          return await Promise.race([status, new Promise<RemoteScheduleInbox>(resolve => {
            timer = setTimeout(() => resolve({ ...base, error: '正在同步这台主机的定时任务…' }), 5500);
          })]);
        } finally { clearTimeout(timer); }
      }));
      res.set('Cache-Control', 'no-store').json({ hosts });
    } catch { res.status(503).json({ error: '无法读取 SSH 主机列表。' }); }
  });

  app.all([SSH_SCHEDULE_API + '/hosts/:hostId', SSH_SCHEDULE_API + '/hosts/:hostId/*'], async (req, res) => {
    const { hostId } = req.params;
    const tail = req.params[0] ? '/' + req.params[0] : '';
    if (!identifier.test(hostId) || (tail && !remoteRoute.test(tail))) return res.sendStatus(404);
    const download = tail.includes('/artifacts/');
    const method = req.method;
    const allowed = !tail ? ['GET', 'POST'] : download || tail === '/targets' ? ['GET'] :
      tail === '/preview' || tail.endsWith('/run') || tail.endsWith('/resume') ? ['POST'] : ['PATCH', 'DELETE'];
    if (!allowed.includes(method)) return res.sendStatus(405);
    try {

      if (ssh.syncPaused(hostId)) return res.status(409).json({ error: '同步已暂停，请在远程访问中重新连接完整工作区。' });
      const reply = await ssh.requestScheduleHost(hostId, '/api/schedules' + tail, method,
        ['POST', 'PATCH'].includes(method) ? req.body : undefined);
      if (tail === '/targets' && reply.status === 404) {
        return res.status(409).json({ error: '请将主机上的 Clab 工作区服务更新到支持远程定时的版本。' });
      }
      if (download && reply.ok && reply.body) {
        const disposition = reply.headers.get('content-disposition');
        if (disposition) res.set('Content-Disposition', disposition);
        res.set({ 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        await pipeline(Readable.fromWeb(reply.body as ReadableStream<Uint8Array>), res).catch(() => {});
        return;
      }
      const body = await reply.json().catch(() => ({ error: '远程主机没有返回有效的定时任务结果。' }));
      res.status(reply.status).json(body);
    } catch { if (!res.headersSent) res.status(502).json({ error: '未收到远程主机的确认，请检查连接和任务记录。' }); }
  });
}

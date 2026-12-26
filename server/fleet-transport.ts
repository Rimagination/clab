export interface FleetTransport {
  hosts(): Array<{ id: string; name: string; url?: string }>;
  request(hostId: string, path: string, body?: unknown): Promise<Response>;
}

type Link = { id: string; name: string; url: string; port: number; token: string; signal?: AbortSignal };

// A deliberate workspace connection is the capability. Never start a tunnel on
// demand here or reuse the background scheduler's link or a paired-chat tunnel.
export function createFleetTransport(links: () => Link[]): FleetTransport {
  return {
    hosts: () => links().map(({ id, name, url }) => ({ id, name, url })),
    async request(id, path, body) {
      const link = links().find(item => item.id === id);
      if (!link) throw new Error('工作区已断开，请在远程访问设置中重新连接。');
      const transfer = /^\/api\/session-transfer\/peer\/(export|inspect|import|status)$/.test(path);
      const allowed = body === undefined ? path === '/api/fleet/peer/snapshot'
        : transfer || /^\/api\/fleet\/peer\/(dispatch|dispatch-status|dispatch-inspect|dispatch-stop|approve|decision)$/.test(path)
          || /^\/api\/workbench\/(questions|review)\/[a-zA-Z0-9_.:-]{1,160}$/.test(path);
      if (!allowed || path.endsWith('/..') || path.endsWith('/.')) throw new Error('不支持的主机操作。');
      const timeout = AbortSignal.timeout(transfer ? 60_000 : body ? 25_000 : 8_000);
      const response = await fetch(`http://127.0.0.1:${link.port}${path}`, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        signal: link.signal ? AbortSignal.any([link.signal, timeout]) : timeout,
        headers: { 'x-clab-token': link.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.body) return response;
      const limit = (transfer ? 20 : 8) * 1024 * 1024;
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if ((bytes += value.byteLength) > limit) {
          await reader.cancel();
          throw new Error('主机返回的数据超过大小限制。');
        }
        chunks.push(value);
      }
      return new Response(Buffer.concat(chunks), { status: response.status, headers: { 'content-type': 'application/json' } });
    },
  };
}


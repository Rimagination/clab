const SOCKET = /^\/socket\/([a-f0-9]{32})(?:\/([a-f0-9]{32}))?$/;
const MAX_FRAME = 512_000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = SOCKET.exec(url.pathname);
    if (route) {
      if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response(null, { status: 426 });
      }
      const keyHash = env.CLAB_HOST_KEY_HASH;
      if (!/^[a-f0-9]{64}$/.test(keyHash ?? '') || route[1] !== keyHash.slice(0, 32)) {
        return new Response(null, { status: 404 });
      }
      if (route[2]) {
        if (request.headers.get('Origin') !== url.origin) return new Response(null, { status: 403 });
      } else {
        const bearer = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
        if (!bearer) return new Response(null, { status: 403 });
        const actual = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bearer));
        const expected = Uint8Array.from(keyHash.match(/../g), byte => parseInt(byte, 16));
        if (!crypto.subtle.timingSafeEqual(actual, expected)) return new Response(null, { status: 403 });
      }
      return env.ROOMS.getByName(route[1]).fetch(request);
    }
    if (url.pathname === '/health') return Response.json({ service: 'Clab Connect', protocol: 1 });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    const wsOrigin = url.origin.replace(/^http/, 'ws');
    response.headers.set('Content-Security-Policy', `default-src 'none'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self' ${wsOrigin}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  },
};

export class ConnectRoom {
  constructor(state) { this.state = state; }

  fetch(request) {
    const [, , peer] = SOCKET.exec(new URL(request.url).pathname);
    const host = this.state.getWebSockets('host').find(socket => socket.readyState === 1);
    if (peer) {
      if (!host) {
        return new Response('Host offline', { status: 503 });
      }
      if (this.state.getWebSockets(peer).length || this.state.getWebSockets('phone').length >= 12) {
        return new Response(null, { status: 429 });
      }
    }
    const [client, server] = Object.values(new WebSocketPair());
    if (peer) {
      this.state.acceptWebSocket(server, ['phone', peer]);
      server.serializeAttachment({ peer, generation: host.deserializeAttachment()?.generation });
    } else {
      for (const socket of this.state.getWebSockets()) socket.close(1012, 'Host reconnected');
      this.state.acceptWebSocket(server, ['host']);
      // Attach the connection generation to the sockets, so it survives room hibernation.
      server.serializeAttachment({ host: true, generation: crypto.randomUUID() });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, data) {
    if (socket.readyState !== 1) return;
    if (typeof data !== 'string' || data.length > MAX_FRAME) return socket.close(1009, 'Frame too large');
    const identity = socket.deserializeAttachment();
    const host = this.state.getWebSockets('host').find(connection => connection.readyState === 1);
    if (!host || host.deserializeAttachment()?.generation !== identity?.generation) {
      socket.close(1012, 'Host changed');
      return;
    }
    if (identity?.host) {
      if (!identity.generation && socket !== host) return;
      let frame;
      try { frame = JSON.parse(data); } catch { return socket.close(1007, 'Invalid frame'); }
      if (!/^[a-f0-9]{32}$/.test(frame?.peer) || typeof frame.data !== 'string') return socket.close(1007, 'Invalid frame');
      for (const client of this.state.getWebSockets(frame.peer)) {
        if (client.readyState === 1 && client.deserializeAttachment()?.generation === identity.generation) client.send(frame.data);
      }
    } else if (identity?.peer) {
      host.send(JSON.stringify({ peer: identity.peer, data }));
    }
  }

  webSocketClose(socket) {
    const identity = socket.deserializeAttachment();
    if (identity?.host && !this.state.getWebSockets('host').some(other => other !== socket && other.readyState === 1)) {
      for (const client of this.state.getWebSockets('phone')) {
        if (client.readyState === 1 && client.deserializeAttachment()?.generation === identity.generation) client.close(1012, 'Host offline');
      }
    } else if (identity?.peer) {
      const host = this.state.getWebSockets('host').find(connection => connection.readyState === 1);
      if (host && host.deserializeAttachment()?.generation === identity.generation &&
        !this.state.getWebSockets(identity.peer).some(other => other !== socket && other.readyState === 1)) {
        host.send(JSON.stringify({ peer: identity.peer, closed: true }));
      }
    }
  }

  webSocketError(socket) { this.webSocketClose(socket); }
}

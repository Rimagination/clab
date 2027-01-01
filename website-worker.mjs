const releaseBase = 'https://github.com/Rimagination/clab/releases/download';
const downloads = new Map([
  ['/download/Clab-0.2.4.2-x64-setup.exe', {
    installer: 'Clab-0.2.4.2-x64-setup.exe',
    installerSize: '169296978',
    build: '627004dc',
    releaseTag: 'v0.2.4.2',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.4.1-x64-setup.exe', {
    installer: 'Clab-0.2.4.1-x64-setup.exe',
    installerSize: '169278463',
    build: 'a8ae6bb5',
    releaseTag: 'v0.2.4.1',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.4-x64-setup.exe', {
    installer: 'Clab-0.2.4-x64-setup.exe',
    installerSize: '168725858',
    build: '86ea4332',
    releaseTag: 'v0.2.4',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.3-x64-setup.exe', {
    installer: 'Clab-0.2.3-x64-setup.exe',
    installerSize: '168623869',
    build: 'c75eaa8f',
    releaseTag: 'v0.2.3',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.2.1-x64-setup.exe', {
    installer: 'Clab-0.2.2.1-x64-setup.exe',
    installerSize: '168520922',
    build: '9d89b1a2',
    releaseTag: 'v0.2.2.1',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.2-x64-setup.exe', {
    installer: 'Clab-0.2.2-x64-setup.exe',
    installerSize: '168458448',
    build: '726e9fa0',
    releaseTag: 'v0.2.2',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.1-x64-setup.exe', {
    installer: 'Clab-0.2.1-x64-setup.exe',
    installerSize: '167060581',
    build: '77d7949f',
    releaseTag: 'v0.2.1',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.0-x64-setup.exe', {
    installer: 'Clab-0.2.0-x64-setup.exe',
    installerSize: '174630306',
    build: '55b00e77',
    releaseTag: 'v0.2.0',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.1.0-x64-setup.exe', {
    installer: 'Clab-0.1.0-x64-setup.exe',
    installerSize: '185165034',
    releaseTag: '0.1.0',
    contentType: 'application/octet-stream',
  }],
  ['/download/Clab-0.2.4-arm64.dmg', {
    installer: 'Clab-0.2.4-arm64.dmg',
    installerSize: '198197697',
    build: '604e6376',
    releaseTag: '0.2.4-macos',
    contentType: 'application/x-apple-diskimage',
  }],
  ['/download/Clab-0.1.0-arm64.dmg', {
    installer: 'Clab-0.1.0-arm64.dmg',
    installerSize: '190156568',
    releaseTag: '0.1.0-macos',
    contentType: 'application/x-apple-diskimage',
  }],
]);

export default {
  async fetch(request, env) {
    const download = downloads.get(new URL(request.url).pathname);
    if (!download) {
      return env.ASSETS.fetch(request);
    }
    const { installer, installerSize, releaseTag, contentType } = download;
    const releaseUrl = `${releaseBase}/${releaseTag}/${installer}`;
    const source = download.build ? `${releaseUrl}?build=${download.build}` : releaseUrl;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    const requestHeaders = new Headers({ 'Accept-Encoding': 'identity' });
    for (const name of ['Range', 'If-Range']) {
      const value = request.headers.get(name);
      if (value) requestHeaders.set(name, value);
    }

    let upstream;
    try {
      upstream = await fetch(source, { method: request.method, headers: requestHeaders, redirect: 'follow' });
    } catch {
      return new Response('Installation package is temporarily unavailable.', { status: 502 });
    }

    if (upstream.status === 416) {
      await upstream.body?.cancel();
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${installerSize}` } });
    }
    const length = upstream.headers.get('Content-Length');
    if (![200, 206].includes(upstream.status) || (upstream.status === 200 && length && length !== installerSize)) {
      await upstream.body?.cancel();
      return new Response('Installation package is temporarily unavailable.', { status: 502 });
    }

    const headers = new Headers({
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${installer}"`,
      'Cache-Control': download.build ? 'public, max-age=0, must-revalidate' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    });
    for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};

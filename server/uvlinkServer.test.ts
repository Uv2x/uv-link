import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';
import type { ServerMessage } from '../src/shared/protocol';
import { lanAddresses, startUvLinkServer, type RunningUvLinkServer, type UvLinkServerOptions } from './uvlinkServer';
import { isHomeNetworkHost, isOwnPage } from './requestTrust';

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function withServer(run: (server: RunningUvLinkServer) => Promise<void>, options: Partial<UvLinkServerOptions> = {}) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvlink-static-'));
  const server = await startUvLinkServer({ port: await freePort(), staticDir, advertise: false, printBanner: false, ...options });
  try {
    await run(server);
  } finally {
    await server.close();
    fs.rmSync(staticDir, { recursive: true, force: true });
  }
}

/** A page connected to the signaling server; `next(type)` waits for a message of that type. */
async function connect(port: number, hello: object, headers: { origin?: string } = {}, host = '127.0.0.1') {
  const ws = new WebSocket(`ws://${host}:${port}/ws/signaling`, headers);
  const inbox: ServerMessage[] = [];
  let wake = () => {};
  ws.on('message', (data) => {
    inbox.push(JSON.parse(String(data)));
    wake();
  });
  await new Promise<void>((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  const next = async <T extends ServerMessage['type']>(type: T): Promise<Extract<ServerMessage, { type: T }>> => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const at = inbox.findIndex((m) => m.type === type);
      if (at >= 0) return inbox.splice(at, 1)[0] as Extract<ServerMessage, { type: T }>;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    throw new Error(`no "${type}" message; got ${inbox.map((m) => m.type).join(', ')}`);
  };
  send(hello);
  const welcome = await next('welcome');
  const close = () => new Promise<void>((resolve) => (ws.once('close', () => resolve()), ws.close()));
  return { ws, inbox, send, next, close, id: welcome.clientId };
}

const TV = { type: 'hello', role: 'tv', tvId: 'tv-a', name: 'Test TV', device: 'TV' };
const PC = { type: 'hello', role: 'sender' };
const alive = async (port: number) => (await fetch(`http://127.0.0.1:${port}/api/info`)).status === 200;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('malformed and oversized requests do not stop the server', async () => {
  await withServer(async ({ port }) => {
    const raw = net.connect(port, '127.0.0.1');
    raw.on('error', () => {});
    raw.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await new Promise((resolve) => raw.once('close', resolve));
    assert.ok(await alive(port));

    const pc = await connect(port, PC);
    const closed = new Promise((resolve) => pc.ws.once('close', resolve));
    pc.ws.send('x'.repeat(300 * 1024));
    await closed;
    assert.ok(await alive(port));
  });
});

test("other websites can't connect; Uv Link's own pages can", async () => {
  let audioStarted = 0;
  const capture = {
    sources: async () => [],
    choose: () => {},
    openAppAudio: () => {
      audioStarted++;
      return null;
    }
  };
  await withServer(
    async ({ port }) => {
      await assert.rejects(connect(port, PC, { origin: 'https://evil.example' }), /403/);
      await (await connect(port, PC, { origin: `http://127.0.0.1:${port}` })).close();

      const audio = new WebSocket(`ws://127.0.0.1:${port}/ws/app-audio`, { origin: 'https://evil.example' });
      const error = await new Promise<Error>((resolve) => audio.once('error', resolve));
      assert.match(error.message, /403/);
      assert.equal(audioStarted, 0);

      const status = (host: string) =>
        new Promise((resolve, reject) =>
          http
            .get({ host: '127.0.0.1', port, path: '/api/capture/sources', headers: { Host: host }, agent: false }, (res) => {
              res.resume();
              resolve(res.statusCode);
            })
            .on('error', reject)
        );
      assert.equal(await status(`localhost:${port}`), 200);
      assert.equal(await status('evil.example'), 403);
    },
    { capture }
  );
});

// Through this PC's network address, the server sees the same thing as from another device.
const [lanAddress] = lanAddresses();

test('another device can be a TV, but can neither cast nor see the TV list', { skip: !lanAddress && 'no network' }, async () => {
  await withServer(async ({ port }) => {
    const pc = await connect(port, PC);
    const tv = await connect(port, TV, {}, lanAddress);
    assert.equal((await pc.next('receivers')).receivers[0].id, 'tv-a');

    const intruder = new WebSocket(`ws://${lanAddress}:${port}/ws/signaling`);
    const received: string[] = [];
    intruder.on('message', (data) => received.push(String(data)));
    await new Promise((resolve) => intruder.once('open', resolve));
    intruder.send(JSON.stringify(PC));
    intruder.send(JSON.stringify({ type: 'webrtc:offer', to: 'tv-a', sdp: 'intruder' }));
    assert.equal(await new Promise((resolve) => intruder.once('close', resolve)), 1008);
    assert.deepEqual(received, []);
    assert.ok(!tv.inbox.some((m) => m.type === 'webrtc:offer'));

    assert.equal((await fetch(`http://${lanAddress}:${port}/api/receivers`)).status, 403, 'TV ids stay private');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/receivers`)).status, 200);
    assert.equal((await fetch(`http://${lanAddress}:${port}/api/info`)).status, 200, 'the TV app needs this one');
    await tv.close();
    await pc.close();
  });
});

test('pages come with a strict content policy and only for home-network addresses', async () => {
  await withServer(async ({ port }) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/info`);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'.*frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-powered-by'), null);
    const status = await new Promise((resolve, reject) =>
      http
        .get({ host: '127.0.0.1', port, path: '/api/info', headers: { Host: 'evil.example' }, agent: false }, (r) => {
          r.resume();
          resolve(r.statusCode);
        })
        .on('error', reject)
    );
    assert.equal(status, 403);
  });
});

test('recognizes home-network addresses', () => {
  for (const host of ['localhost:3000', '127.0.0.1:3000', '192.168.8.63:3000', '[::1]:3000', 'MY-PC:3000', 'my-pc.local', 'pc.tail1.ts.net'])
    assert.ok(isHomeNetworkHost(host), host);
  for (const host of [undefined, '', 'evil.example', '192.168.1.5.evil.example', 'localhost.evil.example', 'notlocal.com'])
    assert.ok(!isHomeNetworkHost(host), String(host));
  assert.ok(isOwnPage({ host: '192.168.8.63:3000' }), 'not a browser');
  assert.ok(!isOwnPage({ host: '192.168.8.63:3000', origin: 'http://192.168.8.63:8080' }), 'another port');
  assert.ok(!isOwnPage({ host: 'localhost:3000', origin: 'null' }));
});

test('a TV whose page restarted gets the video again; one that only lost Wi-Fi does not', async () => {
  await withServer(async ({ port }) => {
    const pc = await connect(port, PC);
    let tv = await connect(port, TV);
    pc.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'v=0' });
    await tv.next('webrtc:offer');

    await tv.close();
    tv = await connect(port, { ...TV, castFrom: pc.id });
    await pause(100);
    assert.ok(!pc.inbox.some((m) => m.type === 'webrtc:resend' || m.type === 'webrtc:ended'));

    await tv.close();
    tv = await connect(port, { ...TV, castFrom: null });
    assert.equal((await pc.next('webrtc:resend')).receiverId, 'tv-a');
    await tv.close();
    await pc.close();
  });
});

test('a cast waits for an absent TV, then ends; leaving on purpose ends it at once', async () => {
  await withServer(
    async ({ port }) => {
      const pc = await connect(port, PC);
      let tv = await connect(port, TV);
      pc.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'v=0' });
      await tv.next('webrtc:offer');
      await tv.close();
      pc.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'v=0' });
      assert.equal((await pc.next('webrtc:ended')).tvOffline, true, 'worth retrying while the TV is away');
      assert.equal((await pc.next('webrtc:ended')).tvOffline, undefined, 'over once the time is up');

      tv = await connect(port, TV);
      pc.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'v=0' });
      await tv.next('webrtc:offer');
      const before = Date.now();
      tv.send({ type: 'tv:bye' });
      await pc.next('webrtc:ended');
      assert.ok(Date.now() - before < 300);
      await tv.close();
      await pc.close();
    },
    { castGraceMs: 600 }
  );
});

test("reconnecting never takes the TV from someone who started casting meanwhile", async () => {
  await withServer(async ({ port }) => {
    const first = await connect(port, PC);
    const tv = await connect(port, TV);
    first.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'first' });
    await tv.next('webrtc:offer');

    // The first PC comes back before the server noticed that its old connection is dead.
    const again = await connect(port, PC);
    again.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'again', resume: first.id });
    assert.equal((await tv.next('webrtc:offer')).sdp, 'again');

    const other = await connect(port, PC);
    other.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'other' });
    assert.equal((await tv.next('webrtc:offer')).sdp, 'other', 'starting a cast on purpose does take over');
    await again.next('webrtc:ended');

    again.send({ type: 'webrtc:offer', to: 'tv-a', sdp: 'steal', resume: again.id });
    const refused = await again.next('webrtc:ended');
    assert.match(refused.reason, /Another device/);
    assert.equal(refused.tvOffline, undefined);
    assert.ok(!tv.inbox.some((m) => m.type === 'webrtc:offer'));
  });
});

test('closing does not wait for a running download', async () => {
  const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvlink-downloads-'));
  fs.writeFileSync(path.join(downloadsDir, 'UvLink-TV.apk'), Buffer.alloc(40_000_000));
  try {
    let closedInMs = Infinity;
    await withServer(
      async (server) => {
        await new Promise<void>((resolve) => {
          const request = http.get({ host: '127.0.0.1', port: server.port, path: '/tv.apk', agent: false }, (res) => {
            res.on('error', () => {});
            res.once('data', () => (res.pause(), resolve()));
          });
          request.on('error', () => {});
        });
        const start = Date.now();
        await server.close();
        closedInMs = Date.now() - start;
      },
      { downloadsDir }
    ).catch(() => {}); // withServer closes again
    assert.ok(closedInMs < 1500, `took ${closedInMs} ms`);
  } finally {
    fs.rmSync(downloadsDir, { recursive: true, force: true });
  }
});

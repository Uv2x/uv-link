/**
 * Uv Link server: serves the web app, relays WebRTC signaling between PCs and TVs,
 * announces itself on the LAN (mDNS `_uvlink._tcp`) so the Android TV app can find it,
 * and serves the built TV .apk / PC .exe for download.
 *
 * Used by `server.ts` (npm run dev / npm start) and, bundled, by the Electron PC app.
 */
import express from 'express';
import { createServer, type IncomingMessage, type Server } from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import { Bonjour } from 'bonjour-service';
import type {
  ClientMessage,
  LiveReceiver,
  PacketDirection,
  PacketLogItem,
  ServerMessage,
  TvStatsReport,
  CaptureChoice,
  CaptureSource
} from '../src/shared/protocol';
import type { UpdateStatus } from '../src/shared/updates';
import type { PcUpdater } from './pcUpdater';
import { isHomeNetworkHost, isLoopbackAddress, isOwnPage, securityHeaders } from './requestTrust';

// The PC app (electron-main.cjs) loads these from the same bundle as the server.
export { createPcUpdater } from './pcUpdater';
export { githubRepoFromUrl } from '../src/shared/updates';

export interface UvLinkServerOptions {
  /** Preferred port (default 3000). */
  port?: number;
  /** Try the next ports when the preferred one is taken (the PC app uses this). */
  portFallback?: boolean;
  /** Serve the frontend through Vite with hot reload instead of from `staticDir`. */
  dev?: boolean;
  /** Folder with the built frontend (vite build output). */
  staticDir: string;
  /** Folder holding UvLink-TV.apk / UvLink-PC-Setup.exe to offer for download. */
  downloadsDir?: string;
  /** Announce `_uvlink._tcp` over mDNS so TV apps can find this PC (default true). */
  advertise?: boolean;
  /** Print the startup banner (default true). */
  printBanner?: boolean;
  /** The installed PC app's updater (see pcUpdater.ts); absent for the dev server. */
  updater?: PcUpdater;
  /** How long a TV that dropped off during a cast may take to come back (tests shorten it). */
  castGraceMs?: number;
  /** PC app only: lists screens and windows, and takes the one to capture next (electron-main.cjs). */
  capture?: {
    sources: () => Promise<CaptureSource[]>;
    choose: (choice: CaptureChoice) => void;
    /** Starts capturing the chosen window's program sound (48 kHz stereo s16le), or null if unavailable. */
    openAppAudio?: () => { stream: NodeJS.ReadableStream; stop: () => void } | null;
  };
  /** Version reported by /api/update when there is no updater. */
  appVersion?: string;
}

export interface RunningUvLinkServer {
  port: number;
  lanUrls: () => string[];
  close: () => Promise<void>;
}

export const DOWNLOADS = {
  tvApk: { route: '/tv.apk', file: 'UvLink-TV.apk', type: 'application/vnd.android.package-archive' },
  pcExe: { route: '/pc-setup.exe', file: 'UvLink-PC-Setup.exe', type: 'application/vnd.microsoft.portable-executable' }
} as const;

const MAX_LOGS = 40;
/** How long a TV that dropped its WebSocket stays listed, so a Wi-Fi blip doesn't end the cast. */
const TV_RECONNECT_GRACE_MS = 5000;
/** The same while a cast is running: long enough for a router restart; the PC reconnects by itself. */
const TV_CAST_GRACE_MS = 60_000;
/** Closing waits at most this long for the mDNS goodbye. */
const MDNS_GOODBYE_MS = 1000;
const HEARTBEAT_MS = 15000;
const PORT_FALLBACK_ATTEMPTS = 10;

interface ClientConn {
  id: string;
  ws: WebSocket;
  role: 'unknown' | 'sender' | 'tv';
  /** For TVs: the receiver id this socket speaks for. */
  receiverId: string | null;
  ip: string;
  /** On the PC running Uv Link, not another device. */
  isThisPc: boolean;
  isAlive: boolean;
}

interface ReceiverRecord {
  info: LiveReceiver;
  /** Socket currently speaking for this TV; null while it is reconnecting. */
  clientId: string | null;
  /** Sender client id that is casting to this TV right now. */
  activeSenderId: string | null;
  removalTimer: NodeJS.Timeout | null;
  /** The TV's latest decoder report, kept for troubleshooting (GET /api/receivers). */
  lastStats: TvStatsReport | null;
}

/** IPv4 addresses other devices on the LAN can reach this PC at, most likely first. */
export function lanAddresses(): string[] {
  const virtualAdapter = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|^br-|^veth|Loopback|Tailscale|ZeroTier|utun/i;
  const found: Array<{ address: string; score: number }> = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4' || info.internal || info.address.startsWith('169.254.')) continue;
      let score = 0;
      if (info.address.startsWith('192.168.')) score = 3;
      else if (info.address.startsWith('10.')) score = 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) score = 1;
      if (virtualAdapter.test(name)) score -= 10;
      found.push({ address: info.address, score });
    }
  }
  return found.sort((a, b) => b.score - a.score).map((f) => f.address);
}

function cleanIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) return 'unknown';
  return remoteAddress.replace(/^::ffff:/, '');
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

/** "video H264 · audio opus" — the first-choice codec of each m-line, for the packet log. */
function describeSdp(sdp: string): string {
  const parts: string[] = [];
  for (const media of sdp.split(/\r?\nm=/).slice(1)) {
    const [kind, , , firstPt] = media.split(/\s+/);
    const rtpmap = new RegExp(`a=rtpmap:${firstPt} ([^/\\r\\n]+)`).exec(media);
    if (kind && rtpmap) parts.push(`${kind} ${rtpmap[1]}`);
  }
  return parts.join(' · ') || 'no media';
}

/** "host udp" / "srflx udp" from a candidate line, for the packet log. */
function describeCandidate(candidate: unknown): string {
  const line = typeof (candidate as { candidate?: unknown })?.candidate === 'string'
    ? (candidate as { candidate: string }).candidate
    : '';
  if (!line) return 'end-of-candidates';
  const type = /typ (\w+)/.exec(line)?.[1] ?? '?';
  const protocol = / (udp|tcp) /i.exec(line)?.[1]?.toLowerCase() ?? '';
  return `${type} ${protocol}`.trim();
}

function listenWithFallback(server: Server, port: number, fallback: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = (candidate: number) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE' && fallback && attempt < PORT_FALLBACK_ATTEMPTS) {
          attempt += 1;
          tryListen(candidate + 1);
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(candidate);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, '0.0.0.0');
    };
    tryListen(port);
  });
}

export async function startUvLinkServer(options: UvLinkServerOptions): Promise<RunningUvLinkServer> {
  const {
    port: preferredPort = 3000,
    portFallback = false,
    dev = false,
    staticDir,
    downloadsDir,
    advertise = true,
    printBanner = true,
    updater,
    appVersion = '0.0.0',
    castGraceMs = TV_CAST_GRACE_MS,
    capture
  } = options;

  /** Set once listening; used in URLs and download scripts. */
  let activePort = preferredPort;
  const lanUrls = () => lanAddresses().map((address) => `http://${address}:${activePort}`);

  const app = express();
  app.disable('x-powered-by');
  const headers = securityHeaders(dev);
  app.use((req, res, next) => {
    res.set(headers);
    if (isHomeNetworkHost(req.headers.host)) next();
    else res.status(403).type('text/plain').send('Open Uv Link by its IP address.');
  });
  app.use(express.json({ limit: '32kb' }));

  const httpServer = createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const appAudioWss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  const clients = new Map<string, ClientConn>();
  const receivers = new Map<string, ReceiverRecord>();
  const packetLogs: PacketLogItem[] = [];

  const newId = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

  const sendTo = (client: ClientConn | undefined, msg: ServerMessage) => {
    if (client && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(msg));
    }
  };

  const broadcastToSenders = (msg: ServerMessage) => {
    for (const client of clients.values()) {
      if (client.role === 'sender') sendTo(client, msg);
    }
  };

  const log = (direction: PacketDirection, type: string, summary: string, payloadSize = 0) => {
    const entry: PacketLogItem = {
      id: newId('pkt'),
      timestamp: new Date().toISOString().slice(11, 23),
      direction,
      type,
      summary,
      payloadSize
    };
    packetLogs.unshift(entry);
    if (packetLogs.length > MAX_LOGS) packetLogs.pop();
    broadcastToSenders({ type: 'log', entry });
    return entry;
  };

  const receiverList = (): LiveReceiver[] =>
    [...receivers.values()].map((r) => r.info).sort((a, b) => a.connectedAt - b.connectedAt);

  const publishReceivers = () => broadcastToSenders({ type: 'receivers', receivers: receiverList() });

  const setActiveSender = (record: ReceiverRecord, senderId: string | null) => {
    record.activeSenderId = senderId;
    record.info.status = senderId ? 'streaming' : 'idle';
    publishReceivers();
  };

  const welcome = (client: ClientConn): ServerMessage => ({
    type: 'welcome',
    clientId: client.id,
    receiverId: client.receiverId,
    lanUrls: lanUrls(),
    receivers: receiverList(),
    packetLogs: packetLogs.slice(0, 25)
  });

  const downloadPath = (file: string): string | null => {
    if (!downloadsDir) return null;
    const full = path.join(downloadsDir, file);
    return fs.existsSync(full) ? full : null;
  };

  // ---------------------------------------------------------------- REST

  /** From this PC, not another device on the network. */
  const isLocalRequest = (req: express.Request) =>
    isLoopbackAddress(req.socket.remoteAddress) && isHomeNetworkHost(req.headers.host);

  app.get('/api/info', (_req, res) => {
    res.json({
      app: 'uvlink',
      name: os.hostname(),
      lanUrls: lanUrls(),
      port: activePort,
      receivers: receivers.size,
      downloads: {
        tvApk: downloadPath(DOWNLOADS.tvApk.file) !== null,
        pcExe: downloadPath(DOWNLOADS.pcExe.file) !== null
      }
    });
  });

  app.get('/api/receivers', (req, res) => {
    // A TV's id is its key to its place in the list (and to the cast it's showing): this PC only.
    if (!isLocalRequest(req)) {
      res.status(403).json({ error: 'Only the PC running Uv Link can do this.' });
      return;
    }
    res.json({
      receivers: receiverList(),
      packetLogs: packetLogs.slice(0, 25),
      // Each TV's last decoder report: codec, frames received vs decoded, freezes, browser.
      tvStats: Object.fromEntries([...receivers.values()].map((r) => [r.info.id, r.lastStats]))
    });
  });

  // Built installers. Short URLs on purpose: they get typed on a TV remote.
  for (const download of Object.values(DOWNLOADS)) {
    app.get(download.route, (_req, res) => {
      const file = downloadPath(download.file);
      if (!file) {
        res
          .status(404)
          .type('text/plain')
          .send(`${download.file} has not been built yet. Run "npm run release" on the PC.`);
        return;
      }
      res.type(download.type);
      res.download(file, download.file);
    });
  }

  // Windows launcher: opens the sender as an app window in Edge/Chrome.
  app.get('/api/download/pc-exe-launcher', (_req, res) => {
    const batContent = [
      '@echo off',
      'title Uv Link PC Sender',
      `set UVLINK_URL=http://localhost:${activePort}`,
      'where msedge >nul 2>nul && (start "" msedge --app=%UVLINK_URL% & exit /b)',
      'where chrome >nul 2>nul && (start "" chrome --app=%UVLINK_URL% & exit /b)',
      'start "" %UVLINK_URL%',
      'exit /b'
    ].join('\r\n');
    res.setHeader('Content-Type', 'application/bat');
    res.setHeader('Content-Disposition', 'attachment; filename="UvLink-PC-Sender-Launcher.bat"');
    res.send(batContent);
  });

  // ---------------------------------------------------------------- Updates (PC app)

  // Only the PC app's own window may check or install; other devices just see the status.

  const updateStatus = (req: express.Request): UpdateStatus =>
    updater
      ? { ...updater.status(), canControl: isLocalRequest(req) }
      : {
          state: 'disabled',
          currentVersion: appVersion,
          latestVersion: null,
          progress: null,
          error: null,
          releaseUrl: null,
          checkedAt: null,
          canControl: false
        };

  /** JSON requests only: a web page on another site can't send those to localhost without CORS. */
  const allowUpdateControl = (req: express.Request, res: express.Response): boolean => {
    if (updater && isLocalRequest(req) && req.is('application/json')) return true;
    res.status(403).json({ error: 'Only the Uv Link PC app can do this.' });
    return false;
  };

  app.get('/api/update', (req, res) => {
    res.json(updateStatus(req));
  });

  app.post('/api/update/check', async (req, res) => {
    if (!allowUpdateControl(req, res)) return;
    await updater!.check();
    res.json(updateStatus(req));
  });

  app.post('/api/update/install', (req, res) => {
    if (!allowUpdateControl(req, res)) return;
    if (updater!.status().state !== 'ready') {
      res.status(409).json(updateStatus(req));
      return;
    }
    res.status(202).json(updateStatus(req));
    // Reply first: installing quits the app.
    setTimeout(() => updater!.installNow(), 300);
  });

  // ---------------------------------------------------------------- Capture picker (PC app)

  // Screen and window thumbnails are private: only the PC app's own window may see or choose them.
  app.get('/api/capture/sources', async (req, res) => {
    if (!capture) {
      res.status(404).json({ error: 'Only the Uv Link PC app lists screens and windows.' });
      return;
    }
    if (!isLocalRequest(req)) {
      res.status(403).json({ error: 'Only the Uv Link PC app can do this.' });
      return;
    }
    try {
      res.json({ sources: await capture.sources() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/capture/choice', (req, res) => {
    if (!capture || !isLocalRequest(req) || !req.is('application/json')) {
      res.status(403).json({ error: 'Only the Uv Link PC app can do this.' });
      return;
    }
    const id = typeof req.body?.id === 'string' ? req.body.id.slice(0, 120) : '';
    const audio = req.body?.audio === 'app' || req.body?.audio === 'none' ? req.body.audio : 'system';
    if (!/^(screen|window):[\w:-]+$/.test(id)) {
      res.status(400).json({ error: 'Unknown source.' });
      return;
    }
    capture.choose({ id, audio });
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- Signaling

  httpServer.on('upgrade', (request, socket, head) => {
    // A device that vanishes mid-handshake must not take the server down.
    socket.on('error', () => socket.destroy());
    const pathname = (request.url ?? '/').split('?')[0];
    const isOurs = pathname === '/ws/signaling' || pathname === '/ws/app-audio';
    if (isOurs && !isOwnPage(request.headers)) {
      // Another website open in a browser on this network.
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (pathname === '/ws/signaling') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (pathname === '/ws/app-audio') {
      // One program's sound for "this app only", as raw PCM. PC app window only.
      const local = isLoopbackAddress(request.socket.remoteAddress);
      const audio = local && capture?.openAppAudio ? capture.openAppAudio() : null;
      if (!audio) {
        socket.destroy();
        return;
      }
      appAudioWss.handleUpgrade(request, socket, head, (ws) => {
        audio.stream.on('data', (chunk: Buffer) => {
          if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 1_000_000) ws.send(chunk);
        });
        audio.stream.on('end', () => ws.close());
        ws.on('close', () => audio.stop());
        ws.on('error', () => audio.stop());
      });
    } else if (!dev) {
      // In dev, Vite owns other upgrade paths (hot reload); in production nothing else is served.
      socket.destroy();
    }
  });

  const handleTvHello = (client: ClientConn, msg: Extract<ClientMessage, { type: 'hello'; role: 'tv' }>) => {
    const requestedId = cleanText(msg.tvId, 64);
    const id = requestedId && /^[a-z0-9-]+$/i.test(requestedId) ? requestedId : newId('tv');
    const name = cleanText(msg.name, 60) ?? 'Uv Link TV';
    const device = cleanText(msg.device, 40) ?? 'Browser';
    // Highest refresh rate the TV can show (the TV app reports its display modes); 60 if unknown.
    const maxFps = typeof msg.maxFps === 'number' && msg.maxFps >= 24 && msg.maxFps <= 240 ? Math.round(msg.maxFps) : 60;
    client.role = 'tv';
    client.receiverId = id;

    const existing = receivers.get(id);
    if (existing) {
      // Same TV tab reconnecting: keep its place (and any running cast — media is peer-to-peer).
      if (existing.removalTimer) clearTimeout(existing.removalTimer);
      existing.removalTimer = null;
      const previous = existing.clientId ? clients.get(existing.clientId) : undefined;
      existing.clientId = client.id;
      if (previous && previous !== client) previous.ws.terminate();
      existing.info = { ...existing.info, name, device, ip: client.ip, maxFps };
      sendTo(client, welcome(client));
      log('TV → Server', 'TV RECONNECTED', `${name} is back from ${client.ip}`);
      if (existing.activeSenderId && msg.castFrom !== existing.activeSenderId) {
        // The TV's page restarted (or gave up) and lost the video: ask the PC to send it again.
        sendTo(clients.get(existing.activeSenderId), { type: 'webrtc:resend', receiverId: id });
      }
    } else {
      receivers.set(id, {
        info: { id, name, device, ip: client.ip, status: 'idle', connectedAt: Date.now(), maxFps },
        clientId: client.id,
        activeSenderId: null,
        removalTimer: null,
        lastStats: null
      });
      sendTo(client, welcome(client));
      log('TV → Server', 'TV ONLINE', `${name} (${device}) joined from ${client.ip}`);
    }
    publishReceivers();
  };

  const handleMessage = (client: ClientConn, msg: ClientMessage, size: number) => {
    switch (msg.type) {
      case 'hello': {
        if (msg.role === 'tv') {
          handleTvHello(client, msg);
        } else if (client.isThisPc) {
          client.role = 'sender';
          sendTo(client, welcome(client));
        } else {
          log('Server', 'REFUSED', `${client.ip} tried to cast; casts only start on this PC`);
          client.ws.close(1008, 'Casts only start on the PC running Uv Link.');
        }
        return;
      }

      case 'tv:bye': {
        // The viewer left TV mode on purpose: don't wait for this TV to come back.
        const record = client.receiverId ? receivers.get(client.receiverId) : undefined;
        if (client.role === 'tv' && record?.clientId === client.id) removeReceiver(record);
        return;
      }

      case 'tv:rename': {
        const record = client.receiverId ? receivers.get(client.receiverId) : undefined;
        const name = cleanText(msg.name, 60);
        if (client.role !== 'tv' || !record || !name) return;
        record.info.name = name;
        log('TV → Server', 'TV RENAMED', `Now called ${name}`);
        publishReceivers();
        return;
      }

      case 'webrtc:offer': {
        if (client.role !== 'sender' || typeof msg.sdp !== 'string') return;
        const record = receivers.get(String(msg.to));
        const tv = record?.clientId ? clients.get(record.clientId) : undefined;
        const otherSender = record?.activeSenderId && record.activeSenderId !== client.id ? record.activeSenderId : null;
        if (record && otherSender && msg.resume !== undefined && msg.resume !== otherSender) {
          // This cast lost its connection and someone else has started one since: leave theirs alone.
          sendTo(client, {
            type: 'webrtc:ended',
            receiverId: record.info.id,
            reason: `Another device started casting to ${record.info.name}.`
          });
          return;
        }
        if (!record || !tv || tv.ws.readyState !== WebSocket.OPEN) {
          sendTo(client, {
            type: 'webrtc:ended',
            receiverId: String(msg.to),
            reason: 'That TV is not connected right now.',
            tvOffline: true
          });
          return;
        }
        if (otherSender) {
          sendTo(clients.get(otherSender), {
            type: 'webrtc:ended',
            receiverId: record.info.id,
            reason: `Another device started casting to ${record.info.name}.`
          });
        }
        setActiveSender(record, client.id);
        sendTo(tv, { type: 'webrtc:offer', from: client.id, sdp: msg.sdp });
        log('Sender → TV', 'SDP OFFER', `${describeSdp(msg.sdp)} → ${record.info.name}`, size);
        return;
      }

      case 'webrtc:answer': {
        const record = client.receiverId ? receivers.get(client.receiverId) : undefined;
        if (client.role !== 'tv' || !record || record.activeSenderId !== msg.to || typeof msg.sdp !== 'string') return;
        sendTo(clients.get(msg.to), { type: 'webrtc:answer', from: record.info.id, sdp: msg.sdp });
        log('TV → Sender', 'SDP ANSWER', `${record.info.name} accepted: ${describeSdp(msg.sdp)}`, size);
        return;
      }

      case 'webrtc:ice': {
        if (client.role === 'sender') {
          const record = receivers.get(String(msg.to));
          if (!record || record.activeSenderId !== client.id || !record.clientId) return;
          sendTo(clients.get(record.clientId), { type: 'webrtc:ice', from: client.id, candidate: msg.candidate });
          log('Sender → TV', 'ICE CANDIDATE', describeCandidate(msg.candidate), size);
        } else if (client.role === 'tv') {
          const record = client.receiverId ? receivers.get(client.receiverId) : undefined;
          if (!record || record.activeSenderId !== msg.to) return;
          sendTo(clients.get(msg.to), { type: 'webrtc:ice', from: record.info.id, candidate: msg.candidate });
          log('TV → Sender', 'ICE CANDIDATE', describeCandidate(msg.candidate), size);
        }
        return;
      }

      case 'webrtc:stop': {
        const record = receivers.get(String(msg.to));
        if (client.role !== 'sender' || !record || record.activeSenderId !== client.id) return;
        sendTo(record.clientId ? clients.get(record.clientId) : undefined, { type: 'webrtc:stop', from: client.id });
        setActiveSender(record, null);
        log('Sender → TV', 'STOP', `Cast to ${record.info.name} ended by the PC`, size);
        if (!record.clientId) removeReceiver(record);
        return;
      }

      case 'tv:stats': {
        const record = client.receiverId ? receivers.get(client.receiverId) : undefined;
        if (client.role !== 'tv' || !record || record.activeSenderId !== msg.to) return;
        record.lastStats = msg.stats;
        sendTo(clients.get(msg.to), { type: 'tv:stats', from: record.info.id, stats: msg.stats });
        return;
      }

      case 'tv:decode-stalled': {
        const record = client.receiverId ? receivers.get(client.receiverId) : undefined;
        if (client.role !== 'tv' || !record || record.activeSenderId !== msg.to) return;
        const codec = typeof msg.codec === 'string' ? msg.codec.slice(0, 16) : null;
        record.lastStats = msg.stats;
        sendTo(clients.get(msg.to), { type: 'tv:decode-stalled', from: record.info.id, codec, stats: msg.stats });
        log(
          'TV → Sender',
          'DECODE STALLED',
          `${record.info.name} receives ${codec ?? 'video'} but can't decode it; switching codec`,
          size
        );
        return;
      }
    }
  };

  /** Takes a TV off the list and ends the cast to it, if any. */
  const removeReceiver = (record: ReceiverRecord) => {
    if (record.removalTimer) clearTimeout(record.removalTimer);
    receivers.delete(record.info.id);
    if (record.activeSenderId) {
      sendTo(clients.get(record.activeSenderId), {
        type: 'webrtc:ended',
        receiverId: record.info.id,
        reason: `${record.info.name} disconnected.`
      });
    }
    log('TV → Server', 'TV OFFLINE', `${record.info.name} left`);
    publishReceivers();
  };

  const handleDisconnect = (client: ClientConn) => {
    clients.delete(client.id);

    if (client.role === 'sender') {
      for (const record of receivers.values()) {
        if (record.activeSenderId !== client.id) continue;
        sendTo(record.clientId ? clients.get(record.clientId) : undefined, { type: 'webrtc:stop', from: client.id });
        setActiveSender(record, null);
        log('Server', 'SENDER LEFT', `PC closed the page; stopped cast to ${record.info.name}`);
        // Only the cast kept an absent TV on the list this long.
        if (!record.clientId) removeReceiver(record);
      }
      return;
    }

    if (client.role === 'tv' && client.receiverId) {
      const record = receivers.get(client.receiverId);
      // Ignore sockets that were already replaced by a reconnect.
      if (!record || record.clientId !== client.id) return;
      record.clientId = null;
      if (record.removalTimer) clearTimeout(record.removalTimer);
      record.removalTimer = setTimeout(
        () => removeReceiver(record),
        record.activeSenderId ? castGraceMs : TV_RECONNECT_GRACE_MS
      );
    }
  };

  wss.on('connection', (ws: WebSocket, request: IncomingMessage) => {
    const client: ClientConn = {
      id: newId('c'),
      ws,
      role: 'unknown',
      receiverId: null,
      ip: cleanIp(request.socket.remoteAddress),
      isThisPc: isLoopbackAddress(request.socket.remoteAddress),
      isAlive: true
    };
    clients.set(client.id, client);

    // A broken or oversized message: ws closes the connection itself ('close' follows). Without a
    // listener the error would stop the whole app.
    ws.on('error', (err) => console.warn(`Uv Link: dropped the connection from ${client.ip}: ${err.message}`));

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (data) => {
      const raw = data.toString();
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      try {
        handleMessage(client, msg, raw.length);
      } catch (err) {
        console.error('Signaling message failed:', err);
      }
    });

    ws.on('close', () => handleDisconnect(client));
  });

  // Drop sockets whose device vanished without closing (TV switched off, Wi-Fi lost).
  const heartbeat = setInterval(() => {
    for (const client of clients.values()) {
      if (!client.isAlive) {
        client.ws.terminate();
        continue;
      }
      client.isAlive = false;
      client.ws.ping();
    }
  }, HEARTBEAT_MS);

  // ---------------------------------------------------------------- Frontend

  let closeVite: (() => Promise<void>) | null = null;
  if (dev) {
    // Loaded lazily so the packaged PC app never needs Vite.
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
    closeVite = () => vite.close();
  } else {
    app.use(express.static(staticDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  activePort = await listenWithFallback(httpServer, preferredPort, portFallback);

  // ---------------------------------------------------------------- LAN discovery

  let bonjour: Bonjour | null = null;
  if (advertise) {
    try {
      bonjour = new Bonjour();
      const service = bonjour.publish({
        name: `Uv Link on ${os.hostname()}`,
        type: 'uvlink',
        port: activePort,
        txt: { app: 'uvlink', path: '/?mode=tv' }
      });
      service.on('error', (err: unknown) => console.warn('Uv Link: mDNS announcement failed', err));
    } catch (err) {
      console.warn('Uv Link: mDNS announcement unavailable', err);
      bonjour = null;
    }
  }

  if (printBanner) {
    console.log('');
    console.log('  Uv Link is running.');
    console.log(`  Cast from this PC:   http://localhost:${activePort}`);
    const urls = lanUrls();
    if (urls.length === 0) {
      console.log('  No network address found — connect this PC to Wi-Fi or Ethernet to reach a TV.');
    }
    for (const url of urls) {
      console.log(`  Open on your TV:     ${url}/?mode=tv`);
    }
    console.log('');
  }

  const close = async () => {
    clearInterval(heartbeat);
    for (const record of receivers.values()) {
      if (record.removalTimer) clearTimeout(record.removalTimer);
    }
    for (const client of clients.values()) client.ws.terminate();
    for (const ws of appAudioWss.clients) ws.terminate();
    if (bonjour) {
      const instance = bonjour;
      await new Promise<void>((resolve) => {
        const giveUp = setTimeout(resolve, MDNS_GOODBYE_MS);
        instance.unpublishAll(() => {
          clearTimeout(giveUp);
          resolve();
        });
      });
      instance.destroy();
    }
    await closeVite?.();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      // Don't wait for a device that is still downloading the TV app.
      httpServer.closeAllConnections();
    });
  };

  return { port: activePort, lanUrls, close };
}

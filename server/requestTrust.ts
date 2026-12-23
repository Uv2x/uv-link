/**
 * Which browser pages may talk to the Uv Link server.
 *
 * The server listens on the home network, so any website open on the PC could otherwise connect to
 * it: WebSockets aren't covered by the browser's same-origin rule, and "DNS rebinding" lets a site
 * point its own domain name at this PC. Uv Link's own pages always come from this server, so:
 *  - a WebSocket's Origin must be the address it connects to;
 *  - the Host must be an IP address or a home-network name, never a public domain.
 *
 * Other devices on the network may only be TVs. Browsers allow screen capture on this PC's own
 * address (localhost) and nowhere else on plain http, so a cast can only ever start here.
 */
import { isIP } from 'net';

const HOME_NETWORK_NAME = /(^localhost|\.(localhost|local|lan|home|internal|localdomain|home\.arpa|ts\.net))$/;

/** "192.168.1.20:3000", "[::1]:3000", "my-pc:3000", "my-pc.local" — but not "example.com". */
export function isHomeNetworkHost(host: string | undefined): boolean {
  if (!host) return false;
  let name: string;
  try {
    name = new URL(`http://${host}`).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return false;
  }
  // Names without a dot (a PC's own name) can't be public websites.
  return isIP(name) !== 0 || !name.includes('.') || HOME_NETWORK_NAME.test(name);
}

/** True for Uv Link's own pages, and for programs that aren't browsers (they send no Origin). */
export function isOwnPage(headers: { host?: string; origin?: string }): boolean {
  if (!isHomeNetworkHost(headers.host)) return false;
  if (headers.origin === undefined) return true;
  try {
    return new URL(headers.origin).host === new URL(`http://${headers.host}`).host;
  } catch {
    return false; // "null" (sandboxed pages, local files) or something malformed
  }
}

/** For every page: nothing from other sites runs in it, and no other site can show it in a frame. */
export function securityHeaders(dev: boolean): Record<string, string> {
  const policy = dev
    ? ["frame-ancestors 'none'"] // Vite's hot reload needs inline scripts
    : [
        "default-src 'self'",
        "script-src 'self' blob:", // blob: the audio worklet for "Only this app" sound
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'"
      ];
  return {
    'Content-Security-Policy': policy.join('; '),
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackAddress(address: string | undefined): boolean {
  return LOOPBACK.has(address ?? '');
}

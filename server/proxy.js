// Reverse-proxy awareness: which proxies are trusted to report the client's IP and
// protocol (X-Forwarded-For / X-Forwarded-Proto), and whether a request came in over HTTPS.
//
// The trusted proxies come from TRUST_PROXY when it is set, otherwise from the admin
// setting (Admin → Security → Network), which takes effect without a restart. The admin
// setting only accepts addresses and subnets, never "trust everyone" or a hop count:
// those would let any client that reaches the app's port directly fake its IP.
import express from 'express';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';

let app = null;
let lastProxy = null; // the most recent untrusted peer that sent X-Forwarded-For

/** True when TRUST_PROXY is set to something other than off; the admin setting is then ignored. */
export const proxyFromEnv = () => config.trustProxy !== false;

const NAMES = ['loopback', 'linklocal', 'uniquelocal'];

/** Parse and check an admin-entered list ("172.18.0.5, 10.0.0.0/8"); throws a readable error. */
export function parseProxyList(input) {
  const list = String(input ?? '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.length > 20) throw new Error('At most 20 addresses');
  for (const item of list) {
    if (NAMES.includes(item)) continue;
    if (/^\d+$/.test(item) || ['true', 'yes', 'on', '*', 'all'].includes(item)) throw new Error(`"${item}" isn't an address. Enter the proxy's IP or subnet.`);
    if (/\/0$/.test(item)) throw new Error('A /0 subnet would trust every client');
    try { express().set('trust proxy', [item]); } catch { throw new Error(`"${item}" isn't a valid IP address or subnet`); }
  }
  return list;
}

function current() {
  if (proxyFromEnv()) return config.trustProxy;
  try { return parseProxyList(getSetting('trust_proxy')); } catch { return []; }
}
const asExpress = (v) => (Array.isArray(v) && !v.length ? false : v);

/** Attach to the Express app and apply the current setting. */
export function initProxy(a) { app = a; app.set('trust proxy', asExpress(current())); }

/** Save the admin setting (a list, or empty to stop trusting) and apply it now. */
export function setTrustedProxies(input) {
  if (proxyFromEnv()) throw new Error('TRUST_PROXY is set in the environment; change it there');
  const list = parseProxyList(input);
  setSetting('trust_proxy', list.join(','));
  if (app) app.set('trust proxy', asExpress(list));
  if (list.length) lastProxy = null;
  return list;
}

const bare = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');

/** What the admin screen shows. */
export function proxyStatus() {
  const v = current();
  return {
    source: proxyFromEnv() ? 'env' : (Array.isArray(v) && v.length ? 'admin' : 'off'),
    trusted: v,
    detected: lastProxy,
  };
}

/** Middleware: notice requests that come through a proxy we don't trust yet. */
export function watchProxy(req, _res, next) {
  if (req.get('x-forwarded-for')) {
    const peer = req.socket.remoteAddress;
    const trusts = app?.get('trust proxy fn');
    if (!trusts || !trusts(peer, 0)) {
      if (!lastProxy) console.warn(`[security] Requests arrive through a proxy at ${bare(peer)} that isn't trusted, so every client appears as that address. Trust it in Admin → Security → Network (or set TRUST_PROXY).`);
      lastProxy = { ip: bare(peer), proto: req.get('x-forwarded-proto') || null, host: req.get('x-forwarded-host') || null, at: Date.now() };
    }
  }
  next();
}

/** Whether cookies for this request get the Secure flag: forced by COOKIE_SECURE, otherwise when the request came in over HTTPS. */
export const secureFor = (req) => config.cookieSecure || !!req.secure;

/** Middleware: HSTS on HTTPS requests (or always, with COOKIE_SECURE). */
export function hsts(req, res, next) {
  if (secureFor(req)) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
}

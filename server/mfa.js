// Two-step sign-in helpers: recovery codes, pending-sign-in tickets and passkeys (WebAuthn).
import crypto from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { config } from './config.js';
import { db, now } from './db.js';

// ---- Recovery codes -----------------------------------------------------------
// Ten one-time codes like "k7m2-q9xa-4tpe" (60 random bits each), shown once and stored hashed.
const RC_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i
const RC_COUNT = 10;
const rcHash = (userId, code) => crypto.createHash('sha256').update(`webphoto-recovery:${userId}:${code}`).digest('hex');
const rcNorm = (c) => String(c ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function newRecoveryCodes(userId) {
  const codes = [];
  for (let i = 0; i < RC_COUNT; i++) {
    let raw = '';
    while (raw.length < 12) {
      const b = crypto.randomBytes(1)[0];
      if (b < 248) raw += RC_ALPHABET[b % 31]; // 248 = 31*8, no modulo bias
    }
    codes.push(raw.match(/.{4}/g).join('-'));
  }
  db.transaction(() => {
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)');
    for (const c of codes) ins.run(userId, rcHash(userId, rcNorm(c)), now());
  })();
  return codes;
}
/** Uses up a recovery code; true if it was valid and unused. */
export function useRecoveryCode(userId, code) {
  const n = rcNorm(code);
  if (n.length !== 12) return false;
  return db.prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL').run(now(), userId, rcHash(userId, n)).changes === 1;
}
export const recoveryCodesLeft = (userId) => db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId).n;
export const ensureRecoveryCodes = (userId) => (db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?').get(userId).n ? null : newRecoveryCodes(userId));

/** Admin reset / turning everything off: remove every second factor. */
export function clearSecondFactors(userId) {
  db.transaction(() => {
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL WHERE id = ?').run(userId);
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(userId);
  })();
}
/** Recovery codes only make sense while some second factor exists. */
export function dropRecoveryIfNoFactors(userId) {
  const u = db.prepare('SELECT totp_enabled FROM users WHERE id = ?').get(userId);
  if (!u?.totp_enabled && !db.prepare('SELECT 1 FROM passkeys WHERE user_id = ?').get(userId)) {
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
  }
}

// ---- Pending sign-ins ---------------------------------------------------------
// After a correct password, an account with two-step sign-in gets a short-lived ticket that
// the second step (code, recovery code or passkey) must present. Kept in memory: a restart
// just means typing the password again.
const TICKET_MS = 5 * 60000;
const tickets = new Map();
const tHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
export function newTicket(user) {
  const t = crypto.randomBytes(24).toString('base64url');
  tickets.set(tHash(t), { userId: user.id, username: user.username, exp: now() + TICKET_MS, tries: 0 });
  return t;
}
export function getTicket(t) {
  if (!t) return null;
  const k = tHash(t);
  const v = tickets.get(k);
  if (!v || v.exp < now() || v.tries >= 10) { tickets.delete(k); return null; }
  return { ...v, key: k };
}
export const ticketFailed = (tk) => { const v = tickets.get(tk.key); if (v) v.tries++; };
export const consumeTicket = (tk) => tickets.delete(tk.key);

// ---- Passkeys -----------------------------------------------------------------
const challenges = new Map(); // challenge -> { kind, userId, ticketKey, rpID, exp }
const CHALLENGE_MS = 5 * 60000;
setInterval(() => {
  const t = now();
  for (const [k, v] of tickets) if (v.exp < t) tickets.delete(k);
  for (const [k, v] of challenges) if (v.exp < t) challenges.delete(k);
}, 60000).unref();

const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[');
const isLocalhost = (h) => h === 'localhost' || h.endsWith('.localhost');

/**
 * Which relying party this request belongs to. Passkeys are bound to a domain name (the RP ID)
 * and browsers only offer them in secure contexts: HTTPS, or http://localhost.
 * Throws a 400 with a readable reason when passkeys can't work here.
 */
export function relyingParty(req) {
  const host = (req.hostname || '').toLowerCase();
  const proto = req.protocol;
  const origin = `${proto}://${req.host}`.toLowerCase();
  if (config.webauthnRpId || config.webauthnOrigins.length) {
    const rpID = config.webauthnRpId || new URL(config.webauthnOrigins[0]).hostname;
    return { rpID, origins: config.webauthnOrigins.length ? config.webauthnOrigins : [origin] };
  }
  if (isIp(host)) {
    throw Object.assign(new Error(`Passkeys need a host name, not an IP address (${host}). Open ${config.appName} by its name, e.g. through your HTTPS proxy, or at http://localhost on this machine.`), { status: 400, extra: { passkeyUnavailable: true } });
  }
  if (proto !== 'https' && !isLocalhost(host)) {
    throw Object.assign(new Error(`Passkeys need HTTPS. ${config.appName} is being reached over plain HTTP at ${host}; put it behind an HTTPS proxy (and set TRUST_PROXY) to use passkeys.`), { status: 400, extra: { passkeyUnavailable: true } });
  }
  return { rpID: host, origins: [origin] };
}

function userHandle(userId) {
  const u = db.prepare('SELECT webauthn_handle FROM users WHERE id = ?').get(userId);
  if (u?.webauthn_handle) return u.webauthn_handle;
  const h = crypto.randomBytes(16).toString('base64url');
  db.prepare('UPDATE users SET webauthn_handle = ? WHERE id = ?').run(h, userId);
  return h;
}
const credJson = (p) => ({ id: p.cred_id, transports: p.transports ? JSON.parse(p.transports) : undefined });

export async function registrationOptions(req, user) {
  if (challenges.size >= MAX_CHALLENGES) throw Object.assign(new Error('Too many requests right now. Try again in a minute.'), { status: 503 });
  const { rpID } = relyingParty(req);
  const existing = db.prepare('SELECT cred_id, transports FROM passkeys WHERE user_id = ?').all(user.id);
  const opts = await generateRegistrationOptions({
    rpName: config.appName,
    rpID,
    userName: user.username,
    userDisplayName: user.displayName || user.username,
    userID: Buffer.from(userHandle(user.id), 'base64url'),
    attestationType: 'none',
    excludeCredentials: existing.map(credJson),
    // Discoverable credentials, so the passkey alone can sign in (no username needed).
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  });
  challenges.set(opts.challenge, { kind: 'register', userId: user.id, rpID, exp: now() + CHALLENGE_MS });
  return opts;
}

const challengeOf = (response) => {
  try { return JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString()).challenge; } catch { return null; }
};
function takeChallenge(response, kind) {
  const c = challengeOf(response);
  const v = c && challenges.get(c);
  if (c) challenges.delete(c);
  if (!v || v.kind !== kind || v.exp < now()) return null;
  return { ...v, challenge: c };
}

export async function verifyRegistration(req, user, response, name) {
  const ch = takeChallenge(response, 'register');
  if (!ch || ch.userId !== user.id) throw Object.assign(new Error('This passkey request expired. Try again.'), { status: 400 });
  const { origins } = relyingParty(req);
  let v;
  try {
    v = await verifyRegistrationResponse({ response, expectedChallenge: ch.challenge, expectedOrigin: origins, expectedRPID: ch.rpID, requireUserVerification: false });
  } catch (e) {
    throw Object.assign(new Error(`The passkey could not be verified: ${e.message}`), { status: 400 });
  }
  if (!v.verified) throw Object.assign(new Error('The passkey could not be verified'), { status: 400 });
  const info = v.registrationInfo;
  const provider = info.passkeyProviderMetadata?.friendlyNames?.['en-US'] || Object.values(info.passkeyProviderMetadata?.friendlyNames || {})[0];
  const label = String(name || '').trim().slice(0, 60) || provider || 'Passkey';
  const r = db.prepare(`INSERT INTO passkeys (user_id, cred_id, public_key, counter, transports, name, rp_id, aaguid, device_type, backed_up, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(user.id, info.credential.id, Buffer.from(info.credential.publicKey), info.credential.counter,
    JSON.stringify(info.credential.transports || response.response?.transports || []), label, ch.rpID, info.aaguid, info.credentialDeviceType, info.credentialBackedUp ? 1 : 0, now());
  return db.prepare('SELECT * FROM passkeys WHERE id = ?').get(r.lastInsertRowid);
}

/** Options for signing in: with a ticket (second step) only that user's passkeys; without, any discoverable one. */
// kind 'login': with a ticket (second step) or without (passwordless).
// kind 'reauth': a signed-in user confirming it's them (ticket = { userId }); needs user verification.
const MAX_CHALLENGES = 5000;
export async function authenticationOptions(req, ticket, kind = 'login') {
  if (challenges.size >= MAX_CHALLENGES) throw Object.assign(new Error('Too many sign-in requests right now. Try again in a minute.'), { status: 503 });
  const { rpID } = relyingParty(req);
  const allow = ticket ? db.prepare('SELECT cred_id, transports FROM passkeys WHERE user_id = ? AND rp_id = ?').all(ticket.userId, rpID) : [];
  if (ticket && !allow.length) throw Object.assign(new Error(`You have no passkey for ${rpID}. Use your authenticator app or a recovery code.`), { status: 400 });
  const opts = await generateAuthenticationOptions({
    rpID,
    allowCredentials: allow.map(credJson),
    userVerification: ticket && kind === 'login' ? 'preferred' : 'required',
  });
  challenges.set(opts.challenge, { kind, userId: ticket?.userId ?? null, ticketKey: ticket?.key ?? null, rpID, exp: now() + CHALLENGE_MS });
  return opts;
}

/** Verifies a sign-in assertion; returns { user, passkey, ticketKey } or throws 401. */
export async function verifyAuthentication(req, response, kind = 'login') {
  const fail = (msg = 'That passkey could not be verified') => Object.assign(new Error(msg), { status: 401 });
  const ch = takeChallenge(response, kind);
  if (!ch) throw fail('This passkey request expired. Try again.');
  const pk = db.prepare('SELECT * FROM passkeys WHERE cred_id = ?').get(String(response?.id || ''));
  if (!pk) throw fail('This passkey is not registered here (it may have been removed).');
  if (ch.userId != null && pk.user_id !== ch.userId) throw fail();
  if (pk.rp_id !== ch.rpID) throw fail();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(pk.user_id);
  if (!user || user.disabled) throw fail();
  const handle = response.response?.userHandle;
  if (handle && user.webauthn_handle && handle !== user.webauthn_handle) throw fail();
  const { origins } = relyingParty(req);
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response, expectedChallenge: ch.challenge, expectedOrigin: origins, expectedRPID: ch.rpID,
      credential: { id: pk.cred_id, publicKey: new Uint8Array(pk.public_key), counter: pk.counter, transports: credJson(pk).transports },
      // Passwordless sign-in must prove the person (biometric or device PIN), not just the device.
      requireUserVerification: ch.userId == null || kind === 'reauth',
    });
  } catch (e) {
    throw Object.assign(fail(), { detail: e.message, userId: pk.user_id });
  }
  if (!v.verified) throw Object.assign(fail(), { userId: pk.user_id });
  db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ?, last_ip = ?, backed_up = ? WHERE id = ?')
    .run(v.authenticationInfo.newCounter, now(), req.ip, v.authenticationInfo.credentialBackedUp ? 1 : 0, pk.id);
  return { user, passkey: pk, ticketKey: ch.ticketKey };
}

export const passkeyJson = (p) => ({
  id: p.id, name: p.name, rpId: p.rp_id, createdAt: p.created_at, lastUsedAt: p.last_used_at, lastIp: p.last_ip,
  synced: !!p.backed_up, deviceType: p.device_type,
});

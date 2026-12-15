// Secret-link, device and ticket authentication. HMAC-SHA256 via WebCrypto
// (async). Nothing here is stored: every value is re-derived and compared in
// constant time. Works in Node 20+ and in Workers.

import { constantTimeEqual } from './core/validate.js';
import { isTicketFresh } from './core/state.js';
import { randomToken } from './core/rng.js';

const enc = new TextEncoder();
const keyCache = new Map();

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret, message) {
  let key = keyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(secret, key);
  }
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message))));
}

/** The shortest secrets we will run with. The setup instructions generate 48 random bytes (64 characters). */
export const MIN_MASTER_SECRET = 32;
export const MIN_CREATE_KEY = 24;

/** A secret must exist and be long enough, or nothing may be issued. */
export function secretIsUsable(secret, min = MIN_MASTER_SECRET) {
  return typeof secret === 'string' && secret.length >= min;
}

export const LINK_ROLES = Object.freeze(['host', 'screen']);

/** hostToken / screenToken = HMAC-SHA256(MASTER_SECRET, eventId + ":" + role + ":" + epoch), base64url. */
export async function deriveLinkToken(secret, eventId, role, epoch) {
  if (!LINK_ROLES.includes(role)) throw new Error(`unknown link role: ${role}`);
  return hmac(secret, `${eventId}:${role}:${epoch}`);
}

export async function verifyLinkToken(secret, eventId, role, epoch, presented) {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 100) return false;
  return constantTimeEqual(await deriveLinkToken(secret, eventId, role, epoch), presented);
}

export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const newDeviceId = () => randomToken(16);

/** Cookie value for a device: "<deviceId>.<sig>", bound to the event. Issued only by a valid QR scan. */
export async function signDevice(secret, eventId, deviceId) {
  return `${deviceId}.${await hmac(secret, `dev:${eventId}:${deviceId}`)}`;
}

/** @returns {Promise<string|null>} the device id, or null if the cookie is forged or malformed */
export async function verifyDevice(secret, eventId, value) {
  if (typeof value !== 'string') return null;
  const [deviceId, sig, extra] = value.split('.');
  if (extra !== undefined || !DEVICE_ID_RE.test(deviceId ?? '') || !sig) return null;
  return constantTimeEqual(await hmac(secret, `dev:${eventId}:${deviceId}`), sig) ? deviceId : null;
}

/** Ticket cookie: "<deviceId>.<issuedAt>.<sig>". Valid 5 minutes from the scan (the sign-up form's time budget). */
export async function signTicket(secret, eventId, deviceId, issuedAt) {
  return `${deviceId}.${issuedAt}.${await hmac(secret, `ticket:${eventId}:${deviceId}:${issuedAt}`)}`;
}

/** @returns {Promise<{deviceId: string, issuedAt: number}|null>} */
export async function verifyTicket(secret, eventId, value, now) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [deviceId, issued, sig] = parts;
  if (!DEVICE_ID_RE.test(deviceId) || !/^[0-9]{1,16}$/.test(issued) || !sig) return null;
  const issuedAt = Number(issued);
  if (!constantTimeEqual(await hmac(secret, `ticket:${eventId}:${deviceId}:${issuedAt}`), sig)) return null;
  return isTicketFresh(issuedAt, now) ? { deviceId, issuedAt } : null;
}

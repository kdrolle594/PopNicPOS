import { createHash, randomInt } from 'node:crypto';
import { getTier } from '../../shared/loyalty.js';

// Joining a counter loyalty account to an online one.
//
// A cashier can add a customer at the counter (POST /api/customers). That row
// has no Auth0 login: its auth_uid is a placeholder that starts with "local_".
// It becomes part of an online account in one of two ways:
//   1. Email: the online sign-in has a verified email that matches the counter
//      row, so loadUser puts the Auth0 sub on the counter row (auth.js).
//   2. Link code: the cashier makes a short one-time code for the counter row,
//      and the signed-in customer enters it. The counter row is folded into
//      their online account and removed (routes/customers.js).

export const COUNTER_UID_PREFIX = 'local_';

// Auth0 subs always look like "provider|id", so they never start with this.
export function isCounterAuthUid(authUid) {
  return typeof authUid === 'string' && authUid.startsWith(COUNTER_UID_PREFIX);
}

export function newCounterAuthUid() {
  return `${COUNTER_UID_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// No 0/O, 1/I/L, so a code read out loud or from a slip is hard to get wrong.
export const LINK_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const LINK_CODE_LENGTH = 8;
export const LINK_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Wrong codes allowed in the last hour before redeeming is paused.
export const LINK_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
export const MAX_FAILED_PER_USER = 5;
export const MAX_FAILED_PER_IP = 20;

export function generateLinkCode(rand = randomInt) {
  let code = '';
  for (let i = 0; i < LINK_CODE_LENGTH; i++) {
    code += LINK_CODE_ALPHABET[rand(LINK_CODE_ALPHABET.length)];
  }
  return code;
}

// "ABCDEFGH" -> "ABCD-EFGH"
export function formatLinkCode(code) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

// Accepts what a customer types: any case, spaces or dashes. Returns the bare
// code, or null when it can't be one.
export function normalizeLinkCode(input) {
  if (typeof input !== 'string' || input.length > 40) return null;
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  if (code.length !== LINK_CODE_LENGTH) return null;
  for (const ch of code) if (!LINK_CODE_ALPHABET.includes(ch)) return null;
  return code;
}

// Only the hash is stored, so a database read doesn't hand out live codes.
export function hashLinkCode(code) {
  return createHash('sha256').update(`popnic-link:${code}`).digest('hex');
}

function earliest(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a) <= new Date(b) ? a : b;
}

function latest(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a) >= new Date(b) ? a : b;
}

// Both profiles belong to the same person (the code came from the cashier in
// person), so the balances add up and the tier follows the new total.
export function mergeProfiles(online, counter) {
  const points = (Number(online.loyalty_points) || 0) + (Number(counter.loyalty_points) || 0);
  const totalSpent = Math.round(((Number(online.total_spent) || 0) + (Number(counter.total_spent) || 0)) * 100) / 100;
  return {
    loyalty_points: points,
    loyalty_tier: getTier(points),
    total_spent: totalSpent,
    orders_count: (Number(online.orders_count) || 0) + (Number(counter.orders_count) || 0),
    joined_date: earliest(online.joined_date, counter.joined_date),
    last_visit: latest(online.last_visit, counter.last_visit),
  };
}

// Vercel sets x-real-ip / x-forwarded-for itself; locally it's the socket.
export function clientIp(req) {
  const real = req.headers?.['x-real-ip'];
  if (typeof real === 'string' && real) return real.slice(0, 64);
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim().slice(0, 64);
  return (req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

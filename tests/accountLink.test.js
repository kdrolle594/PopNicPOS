import { describe, it, expect } from 'vitest';
import {
  isCounterAuthUid,
  newCounterAuthUid,
  generateLinkCode,
  formatLinkCode,
  normalizeLinkCode,
  hashLinkCode,
  mergeProfiles,
  clientIp,
  LINK_CODE_ALPHABET,
  LINK_CODE_LENGTH,
} from '../server/lib/accountLink.js';

describe('counter accounts', () => {
  it('tells counter placeholders from Auth0 subs', () => {
    expect(isCounterAuthUid(newCounterAuthUid())).toBe(true);
    expect(isCounterAuthUid('auth0|abc123')).toBe(false);
    expect(isCounterAuthUid('google-oauth2|123')).toBe(false);
    expect(isCounterAuthUid(null)).toBe(false);
  });
});

describe('link codes', () => {
  it('makes 8 characters from the unambiguous alphabet', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateLinkCode();
      expect(code).toHaveLength(LINK_CODE_LENGTH);
      for (const ch of code) expect(LINK_CODE_ALPHABET).toContain(ch);
    }
    expect(LINK_CODE_ALPHABET).not.toMatch(/[01ILO]/);
  });

  it('formats and reads back what a customer types', () => {
    expect(formatLinkCode('ABCD2345')).toBe('ABCD-2345');
    expect(normalizeLinkCode('abcd-2345')).toBe('ABCD2345');
    expect(normalizeLinkCode(' ab cd 23 45 ')).toBe('ABCD2345');
    expect(normalizeLinkCode('ABCD234')).toBeNull();
    expect(normalizeLinkCode('ABCD2340')).toBeNull(); // 0 is not in the alphabet
    expect(normalizeLinkCode(12345678)).toBeNull();
    expect(normalizeLinkCode('A'.repeat(100))).toBeNull();
  });

  it('hashes codes the same way every time', () => {
    expect(hashLinkCode('ABCD2345')).toBe(hashLinkCode('ABCD2345'));
    expect(hashLinkCode('ABCD2345')).not.toBe(hashLinkCode('ABCD2346'));
    expect(hashLinkCode('ABCD2345')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('mergeProfiles', () => {
  it('adds balances and moves the tier up with the new total', () => {
    const merged = mergeProfiles(
      { loyalty_points: 200, total_spent: '120.10', orders_count: 3,
        joined_date: new Date('2026-12-01'), last_visit: new Date('2026-12-20') },
      { loyalty_points: 80, total_spent: '40.25', orders_count: 2,
        joined_date: new Date('2026-06-01'), last_visit: new Date('2026-12-28') },
    );
    expect(merged).toMatchObject({ loyalty_points: 280, loyalty_tier: 'silver', total_spent: 160.35, orders_count: 5 });
    expect(merged.joined_date).toEqual(new Date('2026-06-01'));
    expect(merged.last_visit).toEqual(new Date('2026-12-28'));
  });

  it('handles an empty online account and missing visits', () => {
    const merged = mergeProfiles(
      { loyalty_points: 0, total_spent: 0, orders_count: 0, joined_date: new Date('2027-01-01'), last_visit: null },
      { loyalty_points: 30, total_spent: 0, orders_count: 0, joined_date: new Date('2026-11-01'), last_visit: null },
    );
    expect(merged).toMatchObject({ loyalty_points: 30, loyalty_tier: 'bronze', last_visit: null });
    expect(merged.joined_date).toEqual(new Date('2026-11-01'));
  });
});

describe('clientIp', () => {
  it('prefers the proxy headers, then the socket', () => {
    expect(clientIp({ headers: { 'x-real-ip': '1.2.3.4' } })).toBe('1.2.3.4');
    expect(clientIp({ headers: { 'x-forwarded-for': '5.6.7.8, 10.0.0.1' } })).toBe('5.6.7.8');
    expect(clientIp({ headers: {}, socket: { remoteAddress: '::1' } })).toBe('::1');
  });
});

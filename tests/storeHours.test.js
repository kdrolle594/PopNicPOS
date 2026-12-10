import { describe, it, expect } from 'vitest';
import { isWithinOnlineHours, onlineOrderingStatus, localDayHour } from '../shared/storeHours.js';
import { isCategoryOpen } from '../shared/menuHours.js';

const TZ = 'America/Nassau';
// December: Nassau is UTC-5, so local = UTC - 5h.
const local = (isoLocal) => new Date(`${isoLocal}-05:00`);

describe('online ordering hours', () => {
  it('opens at 6 AM and closes at midnight on weekdays', () => {
    // 2026-12-10 is a Thursday.
    expect(isWithinOnlineHours(local('2026-12-10T05:59:00'), TZ)).toBe(false);
    expect(isWithinOnlineHours(local('2026-12-10T06:00:00'), TZ)).toBe(true);
    expect(isWithinOnlineHours(local('2026-12-10T23:59:00'), TZ)).toBe(true);
    expect(isWithinOnlineHours(local('2026-12-11T00:00:00'), TZ)).toBe(false);
  });

  it('is open on Saturday and closed all of Sunday', () => {
    expect(isWithinOnlineHours(local('2026-12-12T23:30:00'), TZ)).toBe(true); // Saturday
    expect(isWithinOnlineHours(local('2026-12-13T12:00:00'), TZ)).toBe(false); // Sunday noon
    expect(isWithinOnlineHours(local('2026-12-14T06:00:00'), TZ)).toBe(true); // Monday
  });

  it('reads the weekday in the restaurant zone, not UTC', () => {
    // Saturday 11 PM in Nassau is already Sunday in UTC.
    expect(localDayHour(local('2026-12-12T23:00:00'), TZ)).toEqual({ weekday: 6, hour: 23 });
  });

  it('stays closed all day when staff switch it off', () => {
    const status = onlineOrderingStatus({ onlineOrderingEnabled: false }, local('2026-12-10T12:00:00'), TZ);
    expect(status).toMatchObject({ open: false, reason: 'paused' });
  });

  it('explains the hours when closed by the clock', () => {
    const status = onlineOrderingStatus({ onlineOrderingEnabled: true }, local('2026-12-13T12:00:00'), TZ);
    expect(status.open).toBe(false);
    expect(status.reason).toBe('hours');
    expect(status.message).toContain('Monday to Saturday, 6 AM to midnight');
  });

  it('treats missing settings as switched on', () => {
    expect(onlineOrderingStatus(null, local('2026-12-10T12:00:00'), TZ).open).toBe(true);
  });
});

describe('breakfast switch', () => {
  it('blocks breakfast inside its hours when switched off', () => {
    const at = local('2026-12-10T08:00:00');
    expect(isCategoryOpen('Breakfast', at, TZ)).toBe(true);
    expect(isCategoryOpen('Breakfast', at, TZ, { breakfastEnabled: false })).toBe(false);
  });

  it('does not affect other categories', () => {
    expect(isCategoryOpen('Pizza', local('2026-12-10T08:00:00'), TZ, { breakfastEnabled: false })).toBe(true);
  });
});

// When customers can order online. Staff orders on the POS are not limited.
// Hours are in the restaurant's local time (see DEFAULT_RESTAURANT_TZ).

// Open 6 AM up to midnight, Monday to Saturday. Closed all day Sunday.
export const ONLINE_HOURS = {
  openHour: 6,
  closeHour: 24,
  closedWeekdays: [0], // 0 = Sunday
  label: 'Monday to Saturday, 6 AM to midnight',
};

// Staff switches stored in the store_setting table. These are the values
// used when nothing has been saved yet.
export const DEFAULT_STORE_SETTINGS = Object.freeze({
  onlineOrderingEnabled: true,
  breakfastEnabled: true,
});

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Weekday (0 = Sunday) and hour (0-23) at `date` in `timeZone`.
// Without a zone, the device's own zone is used.
export function localDayHour(date, timeZone) {
  if (!timeZone) return { weekday: date.getDay(), hour: date.getHours() };
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { weekday: WEEKDAYS[get('weekday')], hour: Number(get('hour')) % 24 };
}

export function isWithinOnlineHours(date = new Date(), timeZone) {
  const { weekday, hour } = localDayHour(date, timeZone);
  if (ONLINE_HOURS.closedWeekdays.includes(weekday)) return false;
  return hour >= ONLINE_HOURS.openHour && hour < ONLINE_HOURS.closeHour;
}

// { open, reason, message }. reason is null when open, 'paused' when staff
// switched online ordering off, 'hours' outside the opening hours.
export function onlineOrderingStatus(settings, date = new Date(), timeZone) {
  const enabled = settings?.onlineOrderingEnabled ?? DEFAULT_STORE_SETTINGS.onlineOrderingEnabled;
  if (!enabled) {
    return {
      open: false,
      reason: 'paused',
      message: 'Online ordering is closed right now. Please check back soon.',
    };
  }
  if (!isWithinOnlineHours(date, timeZone)) {
    return {
      open: false,
      reason: 'hours',
      message: `Online ordering is closed right now. We take orders ${ONLINE_HOURS.label}.`,
    };
  }
  return { open: true, reason: null, message: '' };
}

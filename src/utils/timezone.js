// timezone.js — timezone-safe schedule helpers used by announcements and events.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOCAL_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/;

export function isValidTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function assertTimezone(timezone) {
  if (!isValidTimezone(timezone)) {
    throw new Error(`Invalid timezone "${timezone}". Use an IANA name such as Africa/Addis_Ababa.`);
  }
  return timezone;
}

export function getZonedParts(date, timezone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const values = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  const weekdayIndex = WEEKDAYS.indexOf(values.weekday);
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
    weekday: weekdayIndex === -1 ? 0 : weekdayIndex,
  };
}

// Convert a wall-clock date/time in a timezone to a UTC epoch in milliseconds.
export function zonedDateTimeToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, timezone) {
  assertTimezone(timezone);
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  let timestamp = target;

  for (let i = 0; i < 4; i += 1) {
    const parts = getZonedParts(new Date(timestamp), timezone);
    const localAsUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const offset = localAsUtc - timestamp;
    const next = target - offset;
    if (next === timestamp) break;
    timestamp = next;
  }

  return timestamp;
}

export function parseTimeString(time) {
  const match = TIME_PATTERN.exec(String(time || '').trim());
  if (!match) {
    throw new Error('Time must use 24-hour HH:MM format, for example 09:00.');
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function parseLocalDateTime(value, timezone) {
  const match = LOCAL_DATETIME_PATTERN.exec(String(value || '').trim());
  if (!match) {
    throw new Error('Date and time must use YYYY-MM-DD HH:MM format.');
  }
  const [, year, month, day, hour, minute] = match.map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || hour > 23
    || minute > 59
  ) {
    throw new Error('That date or time is not valid.');
  }
  return zonedDateTimeToUtc({ year, month, day, hour, minute }, timezone);
}

export function formatInTimezone(value, timezone) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  const parts = getZonedParts(date, timezone);
  const pad = (number) => String(number).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
}

export function normalizeSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object') {
    throw new Error('A schedule is required.');
  }

  const type = String(schedule.type || '').toLowerCase();
  if (type === 'daily') {
    const { hour, minute } = parseTimeString(schedule.time);
    return { type, hour, minute, time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
  }
  if (type === 'weekly') {
    const { hour, minute } = parseTimeString(schedule.time);
    if (schedule.dayOfWeek === null || schedule.dayOfWeek === undefined || schedule.dayOfWeek === '') {
      throw new Error('Day of week is required for a weekly schedule (0=Sunday ... 6=Saturday).');
    }
    const dayOfWeek = Number(schedule.dayOfWeek);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      throw new Error('Day of week must be a number from 0 (Sunday) to 6 (Saturday).');
    }
    return {
      type,
      dayOfWeek,
      hour,
      minute,
      time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }
  if (type === 'interval') {
    const intervalMinutes = Number(schedule.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 15 || intervalMinutes > 43200) {
      throw new Error('Interval must be between 15 and 43200 minutes.');
    }
    return { type, intervalMinutes };
  }
  if (type === 'once') {
    const runAt = Number(schedule.runAt);
    if (!Number.isFinite(runAt) || runAt <= 0) {
      throw new Error('A valid future date and time is required for a one-time announcement.');
    }
    return { type, runAt };
  }

  throw new Error('Schedule type must be daily, weekly, interval, or once.');
}

// Returns the next UTC epoch (ms) for a schedule strictly after `afterMs`.
export function computeNextRun(schedule, afterMs, timezone) {
  const normalized = normalizeSchedule(schedule);
  const after = Number(afterMs);
  assertTimezone(timezone);

  if (normalized.type === 'interval') {
    return after + normalized.intervalMinutes * 60_000;
  }

  if (normalized.type === 'once') {
    return normalized.runAt;
  }

  const local = getZonedParts(new Date(after), timezone);
  const maxDays = normalized.type === 'weekly' ? 8 : 3;

  for (let addDays = 0; addDays <= maxDays; addDays += 1) {
    const calendarDate = new Date(Date.UTC(local.year, local.month - 1, local.day + addDays));
    if (normalized.type === 'weekly' && calendarDate.getUTCDay() !== normalized.dayOfWeek) {
      continue;
    }
    const candidate = zonedDateTimeToUtc(
      {
        year: calendarDate.getUTCFullYear(),
        month: calendarDate.getUTCMonth() + 1,
        day: calendarDate.getUTCDate(),
        hour: normalized.hour,
        minute: normalized.minute,
      },
      timezone,
    );
    if (candidate > after) return candidate;
  }

  throw new Error('Could not calculate the next run time for this schedule.');
}

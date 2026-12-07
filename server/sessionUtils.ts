import type { InstrumentTradeSession, NySessionStatus } from '../shared/types.ts';

const PKT_TIME_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Karachi',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

const PKT_DATE_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Karachi',
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const NY_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZoneName: 'short',
});

const NY_TIME_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true,
});

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseExnessWeekSeconds(label: string): number | null {
  const m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat),\s*(\d{2}):(\d{2}):(\d{2})$/i.exec(label.trim());
  if (!m) return null;
  const dayKey = m[1].slice(0, 1).toUpperCase() + m[1].slice(1, 3).toLowerCase();
  const dayIdx = WEEKDAY_INDEX[dayKey];
  if (dayIdx === undefined) return null;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  const ss = Number(m[4]);
  return dayIdx * 86400 + hh * 3600 + mm * 60 + ss;
}

export function evaluateExnessTradeSessionsAt(
  tradeSessions: InstrumentTradeSession[] | undefined,
  nowUtc: Date,
): { known: boolean; enabled: boolean; tradeMode: string } {
  if (!Array.isArray(tradeSessions) || tradeSessions.length === 0) {
    return { known: false, enabled: false, tradeMode: 'unknown' };
  }
  const secOfWeek =
    nowUtc.getUTCDay() * 86400 +
    nowUtc.getUTCHours() * 3600 +
    nowUtc.getUTCMinutes() * 60 +
    nowUtc.getUTCSeconds();

  for (const slot of tradeSessions) {
    const startSec = parseExnessWeekSeconds(slot.week_start_time);
    const endSec = parseExnessWeekSeconds(slot.week_end_time);
    if (startSec === null || endSec === null) continue;
    if (secOfWeek >= startSec && secOfWeek <= endSec) {
      return {
        known: true,
        enabled: slot.trade_mode === 'enabled',
        tradeMode: slot.trade_mode || 'unknown',
      };
    }
  }
  return { known: false, enabled: false, tradeMode: 'unknown' };
}

function getNyParts(date: Date): {
  weekday: string;
  hour: number;
  minute: number;
  second: number;
  tzShort: string;
} {
  const parts = NY_PARTS_FMT.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  let hour = Number(map.hour ?? 0);
  if (hour === 24) hour = 0;
  return {
    weekday: map.weekday ?? 'Mon',
    hour,
    minute: Number(map.minute ?? 0),
    second: Number(map.second ?? 0),
    tzShort: map.timeZoneName ?? 'EST',
  };
}

function isCalendarWeekendWindow(ny: { weekday: string; hour: number; minute: number }): boolean {
  const min = ny.hour * 60 + ny.minute;
  if (ny.weekday === 'Sat') return true;
  if (ny.weekday === 'Fri' && min >= 17 * 60) return true;
  // Global FX/Gold markets reopen Sunday ~18:00 NY (23:00 UTC)
  if (ny.weekday === 'Sun' && min < 18 * 60) return true;
  return false;
}

export interface ExnessMarketContext {
  instrument?: string;
  tradeMode?: string;
  tradeSessions?: InstrumentTradeSession[];
  lastTickAgeMs?: number | null;
}

export function getNySessionStatus(
  now: Date = new Date(),
  exnessContext?: ExnessMarketContext,
): NySessionStatus {
  const ny = getNyParts(now);
  const nyDstActive = ny.tzShort.toUpperCase().includes('EDT');
  const pktWindowLabel = nyDstActive ? '05:00 PM – 02:00 AM PKT' : '06:00 PM – 03:00 AM PKT';
  const pktOverlapLabel = nyDstActive ? '05:00 PM – 09:00 PM PKT' : '06:00 PM – 10:00 PM PKT';

  const nyMinuteOfDay = ny.hour * 60 + ny.minute;
  const openMinute = 8 * 60; // 08:00 NY
  const closeMinute = 17 * 60; // 17:00 NY

  const isNyWeekday =
    ny.weekday === 'Mon' ||
    ny.weekday === 'Tue' ||
    ny.weekday === 'Wed' ||
    ny.weekday === 'Thu' ||
    ny.weekday === 'Fri';

  const exnessInstrument = exnessContext?.instrument ?? 'XAUUSD';
  const sessionWindow = evaluateExnessTradeSessionsAt(exnessContext?.tradeSessions, now);
  const liveTickActive =
    exnessContext?.lastTickAgeMs !== null &&
    exnessContext?.lastTickAgeMs !== undefined &&
    exnessContext.lastTickAgeMs < 20_000;

  let exnessTradeMode = exnessContext?.tradeMode ?? 'unknown';
  if (sessionWindow.known) {
    exnessTradeMode = sessionWindow.tradeMode;
  } else if (liveTickActive && exnessTradeMode === 'unknown') {
    exnessTradeMode = 'enabled';
  }

  const exnessMarketOpen =
    sessionWindow.known
      ? sessionWindow.enabled || liveTickActive
      : exnessContext?.tradeMode
        ? exnessContext.tradeMode === 'enabled' || liveTickActive
        : liveTickActive || !isCalendarWeekendWindow(ny);

  // Never flag Weekend Closed when Exness API reports the market/feed is open
  const isWeekend = !exnessMarketOpen && isCalendarWeekendWindow(ny);
  const isOpen = isNyWeekday && nyMinuteOfDay >= openMinute && nyMinuteOfDay < closeMinute;

  let minutesRemainingOrUntilOpen = 0;
  if (isOpen) {
    minutesRemainingOrUntilOpen = closeMinute - nyMinuteOfDay;
  } else if (isNyWeekday && nyMinuteOfDay < openMinute) {
    minutesRemainingOrUntilOpen = openMinute - nyMinuteOfDay;
  } else {
    let cursor = now.getTime();
    for (let step = 1; step <= 320; step++) {
      cursor += 15 * 60_000;
      const probe = getNyParts(new Date(cursor));
      const probeWeekday =
        probe.weekday === 'Mon' ||
        probe.weekday === 'Tue' ||
        probe.weekday === 'Wed' ||
        probe.weekday === 'Thu' ||
        probe.weekday === 'Fri';
      const probeMin = probe.hour * 60 + probe.minute;
      if (probeWeekday && probeMin >= openMinute && probeMin < closeMinute) {
        minutesRemainingOrUntilOpen = Math.max(1, step * 15 - (probeMin - openMinute));
        break;
      }
    }
  }

  const pktNowFormatted = `${PKT_TIME_FMT.format(now)} PKT`;
  const pktDateFormatted = PKT_DATE_FMT.format(now);
  const nyNowFormatted = `${NY_TIME_FMT.format(now)} ${ny.tzShort}`;

  const hrs = Math.floor(minutesRemainingOrUntilOpen / 60);
  const mins = minutesRemainingOrUntilOpen % 60;
  const durationLabel = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;

  const statusMessage = isOpen
    ? `New York Session LIVE (${pktWindowLabel}) · Closes in ${durationLabel}`
    : exnessMarketOpen
      ? `Exness ${exnessInstrument} Market OPEN · Outside NY Session · Opens in ${durationLabel} (${pktWindowLabel})`
      : isWeekend
        ? `Weekend Market Closed · Next NY Session opens in ${durationLabel} (${pktWindowLabel})`
        : `Exness Rollover Break · Next NY Session opens in ${durationLabel} (${pktWindowLabel})`;

  return {
    isOpen,
    isWeekend,
    exnessMarketOpen,
    exnessTradeMode,
    exnessInstrument,
    pktNowFormatted,
    pktDateFormatted,
    nyNowFormatted,
    pktWindowLabel,
    pktOverlapLabel,
    nyDstActive,
    minutesRemainingOrUntilOpen,
    statusMessage,
  };
}

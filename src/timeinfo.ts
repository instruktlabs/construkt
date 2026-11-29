/**
 * Local time with a zone abbreviation and UTC offset, from the runtime's own
 * time zone data. No extra packages are needed on any platform.
 */

import type { TimeInfo } from "./model.ts";

// A locale only knows short names for its own region's zones (en-US has EST but
// not CET), so several are tried and the first real abbreviation wins.
const ABBREVIATION_LOCALES = ["en-US", "en-GB", "en-AU", "en-IN", "en-CA", "en-NZ"];
const ABBREVIATION_RE = /^[A-Z]{2,5}$/;

export function isValidZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The IANA zone to use: the configured one if valid, else the system zone. */
export function resolveZone(name = "auto"): string | undefined {
  if (name && name !== "auto" && isValidZone(name)) return name;
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function part(
  moment: Date,
  zone: string | undefined,
  locale: string,
  options: Intl.DateTimeFormatOptions,
  type: Intl.DateTimeFormatPartTypes,
): string {
  const parts = new Intl.DateTimeFormat(locale, { ...options, timeZone: zone }).formatToParts(
    moment,
  );
  return parts.find((item) => item.type === type)?.value ?? "";
}

/** What each locale calls the zone, in the order they are tried. */
export function zoneNames(moment: Date, zone: string | undefined): string[] {
  return ABBREVIATION_LOCALES.map((locale) =>
    part(moment, zone, locale, { timeZoneName: "short" }, "timeZoneName"),
  );
}

/**
 * The abbreviation among the names the locales gave, or "" when there is none.
 * A name such as GMT+11 is only the offset again, which is printed anyway. The
 * one exception is a zero offset: macOS says GMT+0 where others say GMT.
 */
export function pickZoneLabel(names: readonly string[]): string {
  const abbreviation = names.find((name) => ABBREVIATION_RE.test(name));
  if (abbreviation) return abbreviation;
  return /^(GMT|UTC)[+-]0$/.exec(names.find(Boolean) ?? "")?.[1] ?? "";
}

/** Short zone name such as EST. Empty when the runtime only has an offset form. */
export function zoneLabel(moment: Date, zone: string | undefined): string {
  return pickZoneLabel(zoneNames(moment, zone));
}

export function formatOffset(moment: Date, zone: string | undefined): string {
  const raw = part(moment, zone, "en-US", { timeZoneName: "longOffset" }, "timeZoneName");
  const match = /GMT([+-]\d{2}):?(\d{2})?/.exec(raw);
  if (!match) return "UTC+00:00";
  return `UTC${match[1]}:${match[2] ?? "00"}`;
}

interface Clock {
  weekday: string;
  date: string;
  time: string;
}

function clock(moment: Date, zone: string | undefined): Clock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(moment);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return {
    weekday: get("weekday"),
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}:${get("second")}`,
  };
}

export function nowInfo(zoneName = "auto", now: Date = new Date()): TimeInfo {
  const zone = resolveZone(zoneName);
  const { weekday, date, time } = clock(now, zone);
  const offset = formatOffset(now, zone);
  return {
    iso: `${date}T${time}${offset.slice(3)}`,
    weekday,
    date,
    time,
    zone: zoneLabel(now, zone),
    utc_offset: offset,
    iana: zone,
  };
}

/** UTC ISO time -> '2026-11-27 22:10 EST' (or UTC offset where no abbreviation exists). */
export function formatStamp(isoUtc: string, zoneName = "auto"): string {
  const moment = new Date(isoUtc);
  if (Number.isNaN(moment.getTime())) return isoUtc;
  const zone = resolveZone(zoneName);
  const { date, time } = clock(moment, zone);
  const label = zoneLabel(moment, zone) || formatOffset(moment, zone);
  return `${date} ${time.slice(0, 5)} ${label}`;
}

/** UTC ISO text with second precision that also sorts correctly as a string. */
export function stamp(moment: Date): string {
  return `${moment.toISOString().slice(0, 19)}+00:00`;
}

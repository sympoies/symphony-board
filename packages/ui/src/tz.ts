import { zonedDateOnly, zonedHour } from "../../../shared/time.ts";

// Consumer adapter for the same calendar math used by the range API.
export { isValidTimezone, zonedDateOnly, zonedWeekday, zonedHour, zonedDayStartIso, zonedDayEndIso, shiftDateOnly } from "../../../shared/time.ts";

// The calendar day and hour an instant falls on in a zone, or null when it does
// not parse. The zone conversion goes through Intl and is slow, and a long range
// holds tens of thousands of rows (#951). Every zone starts its hours on a UTC
// quarter hour, so one conversion serves the whole quarter.
const quarterHours = new Map<string, Map<number, { date: string; hour: number }>>();

export function zonedDayAndHour(iso: string, tz: string): { date: string; hour: number } | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  let zone = quarterHours.get(tz);
  if (!zone) quarterHours.set(tz, (zone = new Map()));
  const quarter = Math.floor(ms / 900_000);
  let parts = zone.get(quarter);
  if (!parts) zone.set(quarter, (parts = { date: zonedDateOnly(ms, tz), hour: zonedHour(ms, tz) }));
  return parts;
}

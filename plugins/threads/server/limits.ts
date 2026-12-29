// A reset time has some slack, so a resume does not land just before it.
const MARGIN_MS = 2 * 60_000;
// A notice with no readable reset time gets another try after this long.
const RETRY_MS = 30 * 60_000;

// A spend limit is not here: it has no reset time, so only you can lift it.
const NOTICE =
  /(?:you['’]ve hit your (?:(?:session|weekly|usage|opus|sonnet|fable|5-hour) )?limit|(?:5-hour|weekly|session) limit reached|claude ai usage limit reached)/i;
const EPOCH = /usage limit reached\|(\d{10})/i;
const RESET =
  /resets\s+(?:(?:on\s+)?([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([\w/+-]+)\))?/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Returns when to resume, or null if the text is no usage limit notice. */
export function limitResume(text: string, now: Date): Date | null {
  // An agent can quote a notice in a long reply. A real notice is the last line.
  const line = text.trim().split("\n").at(-1) ?? "";
  if (line.length > 200 || !NOTICE.test(line)) return null;
  const reset = resetTime(line, now);
  return new Date(reset ? reset.getTime() + MARGIN_MS : now.getTime() + RETRY_MS);
}

function resetTime(line: string, now: Date): Date | null {
  const epoch = EPOCH.exec(line);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const found = RESET.exec(line);
  if (!found) return null;
  const [, month, day, hour, minute, half, zone = "UTC"] = found;
  const clock = (Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  let today: number[];
  try {
    today = wall(now, zone);
  } catch {
    return null;
  }
  const at = (year: number, m: number, d: number) =>
    fromWall(Date.UTC(year, m, d, clock, Number(minute ?? 0)), zone);
  if (month) {
    const index = MONTHS.indexOf(month.toLowerCase());
    if (index < 0) return null;
    const date = at(today[0], index, Number(day));
    return date > now ? date : at(today[0] + 1, index, Number(day));
  }
  const date = at(today[0], today[1], today[2]);
  return date > now ? date : at(today[0], today[1], today[2] + 1);
}

// The year, month from 0, day, hour and minute on a clock in the zone.
function wall(date: Date, zone: string): number[] {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return [get("year"), get("month") - 1, get("day"), get("hour"), get("minute")];
}

// The instant at which a clock in the zone shows the wall time.
function fromWall(wallAsUtc: number, zone: string): Date {
  const [y, m, d, h, min] = wall(new Date(wallAsUtc), zone);
  return new Date(wallAsUtc - (Date.UTC(y, m, d, h, min) - wallAsUtc));
}

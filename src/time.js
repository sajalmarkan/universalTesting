// All times shown in reports and in the terminal use one time zone: Indian Standard Time unless TIMEZONE says otherwise.
const ALIASES = { india: "Asia/Kolkata", ist: "Asia/Kolkata", kolkata: "Asia/Kolkata", calcutta: "Asia/Kolkata", delhi: "Asia/Kolkata", mumbai: "Asia/Kolkata" };
function pickZone() {
  const asked = String(process.env.TIMEZONE || "").trim().replace(/^['"]|['"]$/g, "");
  const zone = ALIASES[asked.toLowerCase()] || asked || "Asia/Kolkata";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone;
  } catch {
    console.error(`TIMEZONE="${asked}" in .env is not a time zone name (use one like Asia/Kolkata). Using Asia/Kolkata (IST).`);
    return "Asia/Kolkata";
  }
}
const ZONE = pickZone();
const LABEL = process.env.TIMEZONE_LABEL || (ZONE === "Asia/Kolkata" ? "IST" : ZONE);

const full = new Intl.DateTimeFormat("en-IN", {
  timeZone: ZONE, day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
});
const parts = new Intl.DateTimeFormat("en-GB", {
  timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
});

/** "28 Nov 2026, 12:21:26 AM IST" */
export function stamp(date = new Date()) {
  return `${full.format(date).replace(/\b(am|pm)\b/i, m => m.toUpperCase())} ${LABEL}`;
}

/** "00:21:26" for terminal lines. */
export function clock(date = new Date()) {
  const p = Object.fromEntries(parts.formatToParts(date).map(x => [x.type, x.value]));
  return `${p.hour}:${p.minute}:${p.second}`;
}

/** "2026-11-28_00-21-26" in the report time zone, safe for folder names and sorted by time. */
export function fileStamp(date = new Date()) {
  const p = Object.fromEntries(parts.formatToParts(date).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}_${p.hour}-${p.minute}-${p.second}`;
}

/** "28-Nov-2026_12-29-AM" for report file names. */
export function nameStamp(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: ZONE, day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true
  }).formatToParts(date).map(x => [x.type, x.value]));
  return `${p.day}-${p.month}-${p.year}_${p.hour}-${p.minute}-${String(p.dayPeriod || "").toUpperCase()}`;
}

export const zoneLabel = LABEL;
export const zoneName = ZONE;

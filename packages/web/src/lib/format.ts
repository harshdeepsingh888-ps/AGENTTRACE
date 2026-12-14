/**
 * Formatting for numbers a developer scans while debugging. English and
 * fixed separators, so output does not depend on the browser's locale.
 */

const EM_DASH = "—";

function trimZeros(text: string): string {
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/**
 * 0 ms, 850 ms, 1.25 s, 12.3 s, 2 min 5 s, 1 h 2 min. Rounds down at each
 * unit boundary so "59.96 s" never shows as "60.0 s".
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return EM_DASH;
  }
  if (ms < 1000) {
    return `${Math.floor(ms)} ms`;
  }
  if (ms < 10_000) {
    return `${trimZeros((Math.floor(ms / 10) / 100).toFixed(2))} s`;
  }
  if (ms < 60_000) {
    return `${trimZeros((Math.floor(ms / 100) / 10).toFixed(1))} s`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

function group(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 842, 9,999, 12.3k, 1.2M. Exact below ten thousand, where exactness helps. */
export function formatTokens(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count) || count < 0) {
    return EM_DASH;
  }
  const whole = Math.round(count);
  if (whole < 10_000) {
    return group(whole);
  }
  if (whole < 1_000_000) {
    return `${trimZeros((Math.floor(whole / 100) / 10).toFixed(1))}k`;
  }
  return `${trimZeros((Math.floor(whole / 10_000) / 100).toFixed(2))}M`;
}

/** "1,234 in / 56 out", or a dash when neither was recorded. */
export function formatTokenPair(input: number | null, output: number | null): string {
  if (input === null && output === null) {
    return EM_DASH;
  }
  return `${formatTokens(input)} / ${formatTokens(output)}`;
}

/**
 * $12.34 from a dollar up; two significant digits below ($0.0018,
 * $0.000043), since per-call costs are small and their order of magnitude
 * is what matters. Down to $0.00000001, the precision costs are stored to.
 */
export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd < 0) {
    return EM_DASH;
  }
  if (usd === 0) {
    return "$0";
  }
  if (usd >= 1) {
    const [whole = "0", cents = "00"] = usd.toFixed(2).split(".");
    return `$${group(Number(whole))}.${cents}`;
  }
  if (usd < 0.00000001) {
    return "<$0.00000001";
  }
  // toPrecision can produce exponent notation; fixed-point with enough
  // decimals for two significant digits avoids it. Zeros past the second
  // decimal go (0.099999 rounds to 0.10, not 0.100).
  const decimals = Math.max(2, 1 - Math.floor(Math.log10(usd)));
  const text = Number(usd.toPrecision(2)).toFixed(decimals);
  return `$${text.replace(/(\.\d\d\d*?)0+$/, "$1")}`;
}

/** 512 B, 12.3 kB, 4.5 MB. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return EM_DASH;
  }
  if (bytes < 1000) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1_000_000) {
    return `${trimZeros((bytes / 1000).toFixed(1))} kB`;
  }
  return `${trimZeros((bytes / 1_000_000).toFixed(1))} MB`;
}

/** "just now", "42 s ago", "5 min ago", "3 h ago", "2 d ago", then a date. */
export function formatRelativeTime(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) {
    return EM_DASH;
  }
  const seconds = Math.round((now - then) / 1000);
  if (seconds < 0) {
    return "in the future";
  }
  if (seconds < 10) {
    return "just now";
  }
  if (seconds < 60) {
    return `${seconds} s ago`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} min ago`;
  }
  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)} h ago`;
  }
  if (seconds < 30 * 86_400) {
    return `${Math.floor(seconds / 86_400)} d ago`;
  }
  return formatDate(then);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatDate(epochMs: number): string {
  const date = new Date(epochMs);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** 2026-01-15 09:30:00.120 in local time, with the UTC offset. */
export function formatTimestamp(iso: string): string {
  const epochMs = Date.parse(iso);
  if (!Number.isFinite(epochMs)) {
    return EM_DASH;
  }
  const date = new Date(epochMs);
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const zone =
    offset === 0 ? "UTC" : `UTC${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)} ${zone}`
  );
}

const MINUS = "−";

/**
 * A change, signed: "+1.25 s", "−300 ms", "+12", "−$0.0012". A dash when
 * either side was not recorded, "no change" for zero.
 */
export function formatDelta(delta: number | null | undefined, format: (value: number) => string): string {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) {
    return EM_DASH;
  }
  if (delta === 0) {
    return "no change";
  }
  return delta > 0 ? `+${format(delta)}` : `${MINUS}${format(-delta)}`;
}

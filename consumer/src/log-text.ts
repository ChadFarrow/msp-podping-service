/**
 * Untrusted text (a relay NOTICE, an album title, an error message) made safe for
 * one log line: control, line-separator and bidi characters become spaces, and the
 * text is cut to `max` characters. So no outside text can start a fake log line.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function logText(value: unknown, max = 120): string {
  const s = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value);
  const clean = s.replace(UNSAFE, ' ');
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

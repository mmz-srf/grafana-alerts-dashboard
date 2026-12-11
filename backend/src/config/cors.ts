/**
 * Parses CORS_ORIGIN, a comma separated list of origins (or "*").
 * Shared by the HTTP CORS setup (main.ts) and the websocket Origin check so
 * both read the setting the same way. Entries are normalised the way browsers
 * send them (lower-case scheme and host, default port dropped, no trailing slash).
 */
export function parseCorsOrigins(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => {
      try {
        return new URL(o).origin;
      } catch {
        return o.replace(/\/+$/, ''); // "*" or something that isn't a URL
      }
    });
}

/** Value for Express `cors({ origin })`: '*' if any entry is '*' (or none is set), else the list. */
export function corsOriginOption(raw: string | undefined): string | string[] {
  const origins = parseCorsOrigins(raw);
  if (origins.length === 0 || origins.includes('*')) return '*';
  return origins;
}

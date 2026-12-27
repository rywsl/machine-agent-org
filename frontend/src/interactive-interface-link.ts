/**
 * Validate a public interactive-interface URL before placing it in a browser
 * link. Runtime loopback endpoints and non-web schemes must never be exposed
 * through the orchestration graph.
 */
export function safeInteractiveInterfaceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    if (!url.hostname || url.username || url.password || url.search || url.hash) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** Return a browser-safe HTTP(S) URL for runtime-provided links.
 *
 * Gateway and Agent Card projections are persisted/runtime data. Keep malformed
 * or credential-bearing values as text instead of allowing them to become a
 * navigation target or crash a render path.
 */
export function safeHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

export function interactiveInterfaceUrlLabel(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return value;
  }
}

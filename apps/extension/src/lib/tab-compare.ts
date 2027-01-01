/**
 * Identity used to decide whether two tabs show the same page. Plain anchors
 * are ignored; fragments that act as routes (#/path, #!path) are kept.
 */
export function tabKey(value: string): string {
  try {
    const url = new URL(value);
    if (!/^#[/!]/.test(url.hash)) url.hash = "";
    return url.href;
  } catch {
    return value;
  }
}

/** Calendar day in the viewer's time zone, as YYYY-MM-DD. */
export function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function openTabKeys(tabs: Array<{ url?: string; pendingUrl?: string }>): Set<string> {
  return new Set(tabs.flatMap(tab => [tab.url, tab.pendingUrl]).filter(url => !!url).map(url => tabKey(url!)));
}

export const MAX_CHECKED = 5_000;

/** Newest entries last; the oldest drop out beyond the cap. */
export function updateChecked(current: string[], hashes: string[], checked: boolean): string[] {
  const changed = new Set(hashes);
  const rest = current.filter(hash => !changed.has(hash));
  return checked ? [...rest, ...changed].slice(-MAX_CHECKED) : rest;
}

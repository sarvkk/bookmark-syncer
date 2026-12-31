import type { TabUpload } from "@syncer/shared";
import { MAX_TABS, MAX_TAB_BYTES, MAX_TITLE, safeTabUrl } from "../../../../packages/shared/src/tab-policy";

interface BrowserTab {
  incognito?: boolean;
  url?: string;
  title?: string;
}

export class CaptureError extends Error {}

export async function captureTabs(api: { query(filter: {}): Promise<BrowserTab[]> }): Promise<TabUpload> {
  const tabs: TabUpload["tabs"] = [];
  for (const tab of await api.query({})) {
    if (tab.incognito !== false || !tab.url || !safeTabUrl(tab.url)) continue;
    const title = (tab.title ?? "").replaceAll("\0", "").slice(0, MAX_TITLE).replace(/[\uD800-\uDBFF]$/, "");
    tabs.push({ url: tab.url, title });
  }
  if (!tabs.length) throw new CaptureError("No eligible tabs. Your previous snapshot is unchanged.");
  if (tabs.length > MAX_TABS || new TextEncoder().encode(JSON.stringify({ tabs })).length > MAX_TAB_BYTES) {
    throw new CaptureError("Too many tabs or too much data. Limit 200 tabs and 256 KiB. Nothing sent.");
  }
  return { tabs };
}

// Stage before the request so closing the popup or losing the response leaves
// the original selection available for a manual retry, even after a reboot.
export async function sendTabs(
  upload: TabUpload,
  store: (pending: TabUpload | null) => Promise<void>,
  send: (pending: TabUpload) => Promise<number>,
) {
  await store(upload);
  const savedAt = await send(upload);
  await store(null);
  return savedAt;
}

export async function restoreTabs(
  api: { create(options: { url: string; active: false }): Promise<unknown> },
  selected: TabUpload["tabs"],
) {
  let opened = 0;
  for (const { url } of selected) {
    if (!safeTabUrl(url)) continue;
    try {
      await api.create({ url, active: false });
      opened++;
    } catch {
      // Report partial success without logging sensitive URLs.
    }
  }
  return opened;
}

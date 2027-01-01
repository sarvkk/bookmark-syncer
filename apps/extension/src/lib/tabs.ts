import type { TabGroup, TabUpload } from "@syncer/shared";
import { TAB_GROUP_COLORS } from "../../../../packages/shared/src/tabs";
import { tabKey } from "./tab-compare";
import { MAX_TABS, MAX_TAB_BYTES, MAX_TITLE, safeTabUrl } from "../../../../packages/shared/src/tab-policy";

interface BrowserTab {
  incognito?: boolean;
  url?: string;
  title?: string;
  groupId?: number;
}

/** `browser.tabGroups`; absent in browsers without tab groups. */
export interface TabGroupsApi {
  query(filter: {}): Promise<Array<{ id: number; title?: string; color: string }>>;
}

function cleanTitle(title = ""): string {
  return title.replaceAll("\0", "").slice(0, MAX_TITLE).replace(/[\uD800-\uDBFF]$/, "");
}

async function readGroups(api?: TabGroupsApi): Promise<Map<number, TabGroup>> {
  // Losing group labels is better than losing the whole snapshot.
  const rows = await api?.query({}).catch(() => []) ?? [];
  return new Map(rows.map(row => [row.id, {
    title: cleanTitle(row.title),
    color: TAB_GROUP_COLORS.find(color => color === row.color) ?? "grey",
  }]));
}

export class CaptureError extends Error {}

export async function captureTabs(
  api: { query(filter: {}): Promise<BrowserTab[]> },
  groupsApi?: TabGroupsApi,
): Promise<TabUpload> {
  const known = await readGroups(groupsApi);
  const groups: TabGroup[] = [];
  const indexes = new Map<number, number>();
  const tabs: TabUpload["tabs"] = [];
  for (const tab of await api.query({})) {
    if (tab.incognito !== false || !tab.url || !safeTabUrl(tab.url)) continue;
    const entry: TabUpload["tabs"][number] = { url: tab.url, title: cleanTitle(tab.title) };
    const group = tab.groupId === undefined ? undefined : known.get(tab.groupId);
    if (tab.groupId !== undefined && group) {
      let index = indexes.get(tab.groupId);
      if (index === undefined) {
        index = groups.push(group) - 1;
        indexes.set(tab.groupId, index);
      }
      entry.group = index;
    }
    tabs.push(entry);
  }
  if (!tabs.length) throw new CaptureError("No eligible tabs. Your previous snapshot is unchanged.");
  const upload: TabUpload = groups.length ? { tabs, groups } : { tabs };
  if (tabs.length > MAX_TABS || new TextEncoder().encode(JSON.stringify(upload)).length > MAX_TAB_BYTES) {
    throw new CaptureError("Too many tabs or too much data. Limit 200 tabs and 256 KiB. Nothing sent.");
  }
  return upload;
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

export type PlaceInGroup = (tabIds: number[], windowId: number, group: TabGroup) => Promise<void>;

/**
 * Opens the selection in background tabs, skipping duplicates and anything in
 * `open`. Returns the entries that were opened.
 */
export async function restoreTabs(
  api: { create(options: { url: string; active: false }): Promise<{ id?: number; windowId?: number } | void> },
  selected: TabUpload["tabs"],
  options: { open?: ReadonlySet<string>; groups?: TabGroup[]; place?: PlaceInGroup } = {},
): Promise<TabUpload["tabs"]> {
  const opened: TabUpload["tabs"] = [];
  const seen = new Set(options.open);
  const members = new Map<number, { windowId: number; tabIds: number[] }>();
  for (const tab of selected) {
    if (!safeTabUrl(tab.url) || seen.has(tabKey(tab.url))) continue;
    try {
      const created = await api.create({ url: tab.url, active: false });
      seen.add(tabKey(tab.url));
      opened.push(tab);
      if (tab.group === undefined || created?.id === undefined || created.windowId === undefined) continue;
      const entry = members.get(tab.group);
      if (entry) entry.tabIds.push(created.id);
      else members.set(tab.group, { windowId: created.windowId, tabIds: [created.id] });
    } catch {
      // Report partial success without logging sensitive URLs.
    }
  }
  for (const [index, { tabIds, windowId }] of members) {
    const group = options.groups?.[index];
    if (!group) continue;
    // The tabs are already open; a grouping failure leaves them ungrouped.
    await options.place?.(tabIds, windowId, group).catch(() => {});
  }
  return opened;
}

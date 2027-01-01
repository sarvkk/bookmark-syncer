import { browser } from "#imports";
import type { PlaceInGroup, TabGroupsApi } from "./tabs";

/** Undefined where the browser has no tab groups API. */
export function tabGroupsApi(): TabGroupsApi | undefined {
  return browser.tabGroups;
}

/** Joins an open group with the same name and color, or creates one. */
export const placeInGroup: PlaceInGroup = async (tabIds, windowId, group) => {
  const [first, ...rest] = tabIds;
  if (first === undefined || !browser.tabGroups || !browser.tabs.group) return;
  const ids: [number, ...number[]] = [first, ...rest];
  const existing = group.title
    ? (await browser.tabGroups.query({ windowId }))
      .find(row => row.title === group.title && row.color === group.color)
    : undefined;
  if (existing) {
    await browser.tabs.group({ tabIds: ids, groupId: existing.id });
    return;
  }
  const groupId = await browser.tabs.group({ tabIds: ids, createProperties: { windowId } });
  await browser.tabGroups.update(groupId, { title: group.title, color: group.color });
};

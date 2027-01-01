import { browser } from "#imports";
import { digestTextHex } from "@syncer/shared";
import { tabKey, updateChecked } from "./tab-compare";

// Local to this installation. Hashes avoid keeping a readable link history.
const CHECKED_KEY = "checkedTabs";

export function checkedHash(url: string): Promise<string> {
  return digestTextHex(tabKey(url));
}

export async function loadChecked(): Promise<string[]> {
  const value: unknown = (await browser.storage.local.get(CHECKED_KEY))[CHECKED_KEY];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export async function setChecked(hashes: string[], checked: boolean): Promise<string[]> {
  const next = updateChecked(await loadChecked(), hashes, checked);
  await browser.storage.local.set({ [CHECKED_KEY]: next });
  return next;
}

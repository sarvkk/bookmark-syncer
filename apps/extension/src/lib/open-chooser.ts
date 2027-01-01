import { browser } from "#imports";

export const CHOOSER_PATH = "/chooser.html";

export async function openTabChooser(): Promise<void> {
  const url = browser.runtime.getURL(CHOOSER_PATH);
  const existing = (await browser.tabs.query({})).find(tab => tab.url === url || tab.pendingUrl === url);
  if (existing?.id !== undefined) {
    await browser.tabs.update(existing.id, { active: true });
    return;
  }
  await browser.tabs.create({ url });
}

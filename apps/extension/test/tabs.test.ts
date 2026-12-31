import { expect, test } from "bun:test";
import type { TabUpload } from "@syncer/shared";
import { captureTabs, restoreTabs, sendTabs } from "../src/lib/tabs";

const unsafe = [
  "about:config", "chrome://settings", "file:///tmp/example", "javascript:alert(1)",
  "data:text/html,test", "moz-extension://id/test", "chrome-extension://id/test",
  "https://user:pass@example.org/", "http://user@example.org", "http://@example.org",
  "https://example.org\n", "https://", "https://example.org/" + "x".repeat(4096),
];

function mockTabs(engine: "chromium" | "firefox") {
  const existing = [
    { url: "https://example.org/a", title: "A", incognito: false, windowId: 1 },
    { url: "http://example.org/b", incognito: false, windowId: 2 },
    { url: "https://example.org/private", incognito: true, windowId: 3 },
    { url: "https://example.org/unknown" },
    { url: engine === "chromium" ? "chrome://newtab/" : "about:newtab", incognito: false },
    ...unsafe.map(url => ({ url, incognito: false })),
  ];
  const created: { url: string; active: false }[] = [];
  return {
    existing, created,
    async query(options: {}) { expect(options).toEqual({}); return existing; },
    async create(options: { url: string; active: false }) { created.push(options); },
    async remove() { throw new Error("must never close tabs"); },
  };
}

for (const from of ["chromium", "firefox"] as const) {
  for (const to of ["chromium", "firefox"] as const) {
    test(`${from} → ${to} retries the same capture after restart, opens only on selection`, async () => {
      const source = mockTabs(from);
      const destination = mockTabs(to);
      const before = structuredClone(destination.existing);
      const captured = await captureTabs(source);
      expect(captured.tabs).toEqual([
        { url: "https://example.org/a", title: "A" },
        { url: "http://example.org/b", title: "" },
      ]);
      let local = "";
      const store = async (value: TabUpload | null) => { local = JSON.stringify(value); };
      const server: TabUpload[] = [];
      await expect(sendTabs(captured, store, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
      source.existing.length = 0;
      await expect(captureTabs(source)).rejects.toThrow("No eligible");
      expect(await sendTabs(JSON.parse(local), store, async data => {
        server.push(structuredClone(data));
        return 123;
      })).toBe(123);
      expect(local).toBe("null");
      expect(server).toEqual([captured]);
      expect(destination.created).toHaveLength(0);
      const tabs = server[0]!.tabs;
      expect(await restoreTabs(destination, tabs.slice(1))).toBe(1);
      expect(destination.created).toEqual([{ url: tabs[1]!.url, active: false }]);
      expect(await restoreTabs(destination, tabs)).toBe(2);
      expect(await restoreTabs(destination, unsafe.map(url => ({ url, title: "" })))).toBe(0);
      expect(destination.created).toHaveLength(3);
      expect(destination.existing).toEqual(before);
    });
  }
}

test("oversize captures fail whole, and failed storage prevents upload", async () => {
  for (const [count, size] of [[201, 1], [100, 3000]] as const) {
    await expect(captureTabs({ query: async () => Array(count).fill({
      incognito: false, url: "https://example.org/" + "a".repeat(size),
    }) })).rejects.toThrow("Limit");
  }
  const upload = await captureTabs(mockTabs("chromium"));
  let sent = false;
  await expect(sendTabs(upload, async () => { throw new Error("quota"); }, async () => {
    sent = true;
    return 1;
  })).rejects.toThrow("quota");
  expect(sent).toBe(false);
});

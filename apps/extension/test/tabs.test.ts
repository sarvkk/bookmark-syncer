import { expect, test } from "bun:test";
import type { TabUpload } from "@syncer/shared";
import { MAX_CHECKED, dayKey, openTabKeys, tabKey, updateChecked } from "../src/lib/tab-compare";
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
      expect(await restoreTabs(destination, tabs.slice(1))).toHaveLength(1);
      expect(destination.created).toEqual([{ url: tabs[1]!.url, active: false }]);
      expect(await restoreTabs(destination, tabs)).toHaveLength(2);
      expect(await restoreTabs(destination, unsafe.map(url => ({ url, title: "" })))).toHaveLength(0);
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

test("captures tab groups by name and restores them without reopening open tabs", async () => {
  const upload = await captureTabs({ query: async () => [
    { url: "https://example.org/a", title: "A", incognito: false, groupId: 7 },
    { url: "https://example.org/b", title: "B", incognito: false, groupId: -1 },
    { url: "https://example.org/c", title: "C", incognito: false, groupId: 7 },
    { url: "https://example.org/d", title: "D", incognito: false, groupId: 9 },
    { url: "https://example.org/secret", title: "S", incognito: true, groupId: 8 },
  ] }, { query: async () => [
    { id: 7, title: "Research", color: "blue" },
    { id: 8, title: "Private", color: "red" },
    { id: 9, color: "unheard-of" },
  ] });
  expect(upload).toEqual({
    tabs: [
      { url: "https://example.org/a", title: "A", group: 0 },
      { url: "https://example.org/b", title: "B" },
      { url: "https://example.org/c", title: "C", group: 0 },
      { url: "https://example.org/d", title: "D", group: 1 },
    ],
    groups: [{ title: "Research", color: "blue" }, { title: "", color: "grey" }],
  });

  let id = 100;
  const placed: unknown[] = [];
  const opened = await restoreTabs(
    { create: async () => ({ id: id++, windowId: 1 }) },
    [...upload.tabs, upload.tabs[0]!],
    {
      open: openTabKeys([{ url: "https://example.org/c#section" }]),
      groups: upload.groups,
      place: async (...args) => { placed.push(args); throw new Error("grouping unavailable"); },
    },
  );
  expect(opened.map(tab => tab.title)).toEqual(["A", "B", "D"]);
  expect(placed).toEqual([[[100], 1, upload.groups![0]], [[102], 1, upload.groups![1]]]);
});

test("a failing groups API still captures tabs", async () => {
  expect(await captureTabs(
    { query: async () => [{ url: "https://example.org/a", title: "A", incognito: false, groupId: 1 }] },
    { query: async () => { throw new Error("denied"); } },
  )).toEqual({ tabs: [{ url: "https://example.org/a", title: "A" }] });
});

test("comparison ignores anchors, keeps routes and queries, and uses local days", () => {
  expect(tabKey("https://example.org/a#top")).toBe(tabKey("https://EXAMPLE.org/a"));
  expect(tabKey("https://example.org/#/one")).not.toBe(tabKey("https://example.org/#/two"));
  expect(tabKey("https://example.org/?v=1")).not.toBe(tabKey("https://example.org/?v=2"));
  expect(openTabKeys([{ url: "", pendingUrl: "https://example.org/x" }, {}])).toEqual(new Set(["https://example.org/x"]));
  expect(dayKey(new Date(2027, 0, 1, 23, 59).getTime())).toBe("2027-01-01");
  expect(dayKey(new Date(2027, 0, 2, 0, 0).getTime())).toBe("2027-01-02");
});

test("checked links can be unmarked and stay bounded", () => {
  expect(updateChecked(["a", "b"], ["a", "c"], true)).toEqual(["b", "a", "c"]);
  expect(updateChecked(["a", "b"], ["a"], false)).toEqual(["b"]);
  const full = Array.from({ length: MAX_CHECKED }, (_, i) => String(i));
  const next = updateChecked(full, ["new"], true);
  expect(next).toHaveLength(MAX_CHECKED);
  expect(next.at(-1)).toBe("new");
  expect(next[0]).toBe("1");
});

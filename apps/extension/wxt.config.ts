import { defineConfig } from "wxt";

const api = new URL(process.env.SYNC_API_URL ?? "http://localhost:8787");
if ((api.protocol !== "https:" && api.origin !== "http://localhost:8787") ||
    api.username || api.password || api.pathname !== "/" || api.search || api.hash) {
  throw new Error("SYNC_API_URL must be an HTTPS origin or http://localhost:8787");
}

export default defineConfig({
  vite: () => ({ define: { __SYNC_API_URL__: JSON.stringify(api.origin) } }),
  modules: ["@wxt-dev/module-react"],
  // Optional explicit browser binaries (snap/flatpak shims cannot be driven
  // by the dev runner). Example:
  //   WXT_FIREFOX_BIN=$HOME/apps/firefox/firefox bun run dev:firefox
  binaries: {
    chrome: process.env.WXT_CHROME_BIN,
    firefox: process.env.WXT_FIREFOX_BIN,
  },
  srcDir: "src",
  manifest: ({ browser }) => ({
    name: "Bookmark Sync",
    description: "Save open tabs across installations and sync bookmarks.",
    permissions: ["tabs", "tabGroups", "bookmarks", "storage", "alarms"],
    host_permissions: [`${api.origin}/*`],
    ...(browser === "firefox"
      ? {
          browser_specific_settings: {
            gecko: {
              id: "bookmark-sync@syncer.local",
              strict_min_version: "128.0",
              data_collection_permissions: { required: ["browsingActivity", "bookmarksInfo", "authenticationInfo"] },
            },
          },
        }
      : {}),
  }),
});

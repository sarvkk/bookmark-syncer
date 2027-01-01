import { Fragment, useEffect, useState } from "react";
import { browser } from "#imports";
import {
  TabUploadSchema,
  hashTabs,
  importEncryptionKey,
  unsealTabs,
  type EncryptedTabSnapshot,
  type TabGroup,
  type TabHistoryEntry,
  type TabSource,
  type TabUpload,
} from "@syncer/shared";
import { ApiError, deleteSnapshot, listHistory, listSources, readHistory, readSnapshot } from "../../lib/api-client";
import { recordTabUploadSuccess, uploadEncryptedTabs } from "../../lib/auto-tabs";
import { checkedHash, loadChecked, setChecked } from "../../lib/checked-tabs";
import type { StatusResponse } from "../../lib/messages";
import { loadFreshState, pendingTabKey, unlocked, type SyncState } from "../../lib/storage";
import { dayKey, openTabKeys, tabKey } from "../../lib/tab-compare";
import { placeInGroup, tabGroupsApi } from "../../lib/tab-groups";
import { openTabChooser } from "../../lib/open-chooser";
import { captureTabs, CaptureError, restoreTabs, sendTabs } from "../../lib/tabs";

type Tab = TabUpload["tabs"][number];

interface PreviewTab {
  tab: Tab;
  key: string;
  hash: string;
}

interface DecryptedPreview {
  id: string;
  name: string;
  savedAt: number;
  tabs: PreviewTab[];
  groups: TabGroup[];
  encrypted: boolean;
}

function formatDay(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, {
    weekday: "short", year: "numeric", month: "short", day: "numeric",
  });
}

async function decrypt(state: SyncState, raw: EncryptedTabSnapshot): Promise<TabUpload> {
  try {
    const key = await importEncryptionKey(state.encryptionKey!);
    return await unsealTabs(key, { userId: state.userId!, deviceId: raw.deviceId }, raw);
  } catch {
    throw new Error("Could not decrypt snapshot. Check your passphrase and update the extension.");
  }
}

export function Tabs({
  status,
  onStatusChange,
  layout = "popup",
}: {
  status: StatusResponse;
  onStatusChange: (next: StatusResponse) => void;
  layout?: "popup" | "page";
}) {
  const [auth, setAuth] = useState<SyncState>();
  const [pending, setPending] = useState<TabUpload | null>(null);
  const [sources, setSources] = useState<TabSource[]>();
  const [preview, setPreview] = useState<DecryptedPreview>();
  const [selected, setSelected] = useState<number[]>([]);
  const [history, setHistory] = useState<TabHistoryEntry[]>([]);
  const [day, setDay] = useState("");
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(new Set());
  const [checked, setCheckedHashes] = useState<ReadonlySet<string>>(new Set());
  const [onlyNew, setOnlyNew] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("Loading…");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    async function init() {
      const state = await loadFreshState();
      if (!unlocked(state)) throw new Error();
      const key = pendingTabKey(state);
      const local = (await browser.storage.local.get(key))[key];
      if (!live) return;
      if (local) setPending(TabUploadSchema.parse(local));
      setAuth(state);
      if (layout !== "page") return;
      try {
        const rows = await listSources(state);
        if (live) setSources(rows);
      } catch {
        if (live) setError("Cannot load sources. Check your connection and refresh.");
        return;
      }
      try {
        const rows = await listHistory(state);
        if (live) setHistory(rows);
      } catch {
        if (live) setError("Cannot load snapshot dates. Update the API or refresh.");
      }
    }
    void init().catch(() => {
      if (live) setError(layout === "page"
        ? "Cannot read local tab state. Unlock the extension and reload this page."
        : "Cannot read local tab state. Reopen the popup.");
    }).finally(() => { if (live) setBusy(""); });
    return () => { live = false; };
  }, [layout]);

  useEffect(() => {
    if (!auth || layout !== "page") return;
    const timer = setInterval(() => {
      void listSources(auth).then(setSources).catch(() => {});
    }, 15_000);
    return () => clearInterval(timer);
  }, [auth, layout]);

  useEffect(() => {
    let live = true;
    const update = () => {
      void browser.tabs.query({}).then(tabs => {
        if (live) setOpenKeys(openTabKeys(tabs));
      }).catch(() => {});
    };
    update();
    void loadChecked().then(hashes => { if (live) setCheckedHashes(new Set(hashes)); }).catch(() => {});
    const events = [browser.tabs.onCreated, browser.tabs.onUpdated, browser.tabs.onRemoved];
    for (const event of events) event.addListener(update);
    return () => {
      live = false;
      for (const event of events) event.removeListener(update);
    };
  }, []);

  async function run(label: string, action: (state: SyncState) => Promise<void>) {
    if (!auth || busy) return;
    setBusy(label);
    setError("");
    setMessage("");
    try {
      await action(auth);
    } catch (e) {
      setError(e instanceof CaptureError ? e.message :
        e instanceof ApiError && e.status ? `API returned HTTP ${e.status}. Refresh and try again.` :
        e instanceof Error && e.message.includes("decrypt") ? e.message :
        "Action unconfirmed. Check the connection and refresh.");
    } finally {
      setBusy("");
    }
  }

  async function store(state: SyncState, value: TabUpload | null) {
    const key = pendingTabKey(state);
    if (value) await browser.storage.local.set({ [key]: value });
    else await browser.storage.local.remove(key);
    setPending(value);
  }

  async function refresh(state: SyncState) {
    setPreview(undefined);
    setSources(undefined);
    try {
      setSources(await listSources(state));
      setHistory(await listHistory(state));
    } catch {
      setError("Could not refresh sources. Check your connection and refresh.");
    }
  }

  async function save(state: SyncState) {
    const upload = pending ?? await captureTabs(browser.tabs, tabGroupsApi());
    const savedAt = await sendTabs(
      upload,
      value => store(state, value),
      data => uploadEncryptedTabs(state, data),
    );
    await recordTabUploadSuccess(await hashTabs(upload), upload.tabs.length, savedAt);
    const updated = (await browser.runtime.sendMessage({ type: "GET_STATUS" })) as StatusResponse | undefined;
    if (updated) onStatusChange(updated);
    setMessage(`Saved ${upload.tabs.length} encrypted tabs at ${new Date(savedAt).toLocaleString()}.`);
    setBusy("Refreshing…");
    await refresh(state);
  }

  async function toggleAutoSync(enabled: boolean) {
    const updated = (await browser.runtime.sendMessage({
      type: "SET_AUTO_TABS",
      enabled,
    })) as StatusResponse | undefined;
    if (updated) onStatusChange(updated);
    if (auth && enabled) {
      void listSources(auth).then(setSources).catch(() => {});
    }
  }

  async function show(
    target: { id: string; name: string },
    load: () => Promise<{ savedAt: number; upload: TabUpload; encrypted: boolean }>,
  ) {
    setPreview(undefined);
    setSelected([]);
    setQuery("");
    const { savedAt, upload, encrypted } = await load();
    const tabs = await Promise.all(upload.tabs.map(async tab => ({
      tab, key: tabKey(tab.url), hash: await checkedHash(tab.url),
    })));
    setPreview({ ...target, savedAt, encrypted, tabs, groups: upload.groups ?? [] });
  }

  function showLatest(source: TabSource) {
    return run("Decrypting tabs…", state => show({ id: source.deviceId, name: source.name }, async () => {
      const raw = await readSnapshot(state, source.deviceId);
      return "sealed" in raw
        ? { savedAt: raw.savedAt, upload: await decrypt(state, raw), encrypted: true }
        : { savedAt: raw.savedAt, upload: { tabs: raw.tabs, groups: raw.groups }, encrypted: false };
    }));
  }

  function showHistory(entry: TabHistoryEntry) {
    return run("Decrypting tabs…", state => show({ id: entry.id, name: entry.name }, async () => {
      const raw = await readHistory(state, entry.id, entry.deviceId);
      return { savedAt: raw.savedAt, upload: await decrypt(state, raw), encrypted: true };
    }));
  }

  async function openSelected() {
    if (!preview) return;
    const chosen = preview.tabs.filter((_, i) => selected.includes(i));
    // Compare again at click time in case tabs changed since the last render.
    const open = openTabKeys(await browser.tabs.query({}));
    const opened = await restoreTabs(browser.tabs, chosen.map(row => row.tab), {
      open, groups: preview.groups, place: placeInGroup,
    });
    const urls = new Set(opened.map(tab => tab.url));
    setSelected([]);
    const skipped = chosen.filter(row => open.has(row.key)).length;
    setMessage(`Opened ${opened.length} of ${chosen.length} in new tabs.${skipped ? ` Skipped ${skipped} already open.` : ""}`);
    const hashes = chosen.filter(row => urls.has(row.tab.url)).map(row => row.hash);
    setCheckedHashes(new Set(await setChecked(hashes, true)));
  }

  const days = [...new Map(history.map(entry => [dayKey(entry.savedAt), entry.savedAt]))];
  const dayEntries = history.filter(entry => dayKey(entry.savedAt) === day);
  const rows = (preview?.tabs ?? []).map((row, index) => ({
    ...row, index, open: openKeys.has(row.key), checked: checked.has(row.hash),
  }));
  const fresh = rows.filter(row => !row.open && !row.checked);
  const needle = query.trim().toLowerCase();
  const visible = (onlyNew ? fresh : rows).filter(row =>
    !needle ||
    row.tab.title.toLowerCase().includes(needle) ||
    row.tab.url.toLowerCase().includes(needle),
  );
  const selectedRows = rows.filter(row => selected.includes(row.index));
  const allChecked = selectedRows.length > 0 && selectedRows.every(row => row.checked);

  return <section className="tabs">
    {layout === "popup" && <>
      <p className="hint">Encrypted in your browser before upload. Private and non-web tabs are skipped.</p>
      <label className="auto-toggle">
        <input
          type="checkbox"
          checked={status.autoSyncTabs}
          disabled={!!busy || !auth}
          onChange={e => void toggleAutoSync(e.target.checked)}
        />
        <span>Auto-sync open tabs</span>
      </label>
      <p className="hint">
        {status.autoSyncTabs
          ? status.lastTabSyncAt
            ? `Last auto-save: ${new Date(status.lastTabSyncAt).toLocaleString()}${status.tabCount ? ` (${status.tabCount} tabs)` : ""}`
            : "Waiting for eligible tabs…"
          : "Auto-sync paused. Use Save open tabs when ready."}
      </p>
      {status.lastTabError && status.autoSyncTabs && <p className="warn detail">{status.lastTabError}</p>}
    </>}
    <fieldset disabled={!!busy || !auth}>
      {layout === "popup" && (pending && busy !== "Uploading…" ? <>
        <p className="warn">Upload unconfirmed. {pending.tabs.length} tabs kept locally for retry.</p>
        <button onClick={() => run("Uploading…", save)}>Retry upload</button>
        <button onClick={() => run("Discarding…", state => store(state, null))}>Discard local copy</button>
      </> : <button onClick={() => run("Uploading…", save)}>{busy === "Uploading…" ? "Saving…" : "Save open tabs now"}</button>)}
      {layout === "popup" ? (
        <button className="primary" onClick={() => void openTabChooser().then(() => window.close()).catch(() => {
          setError("Could not open the tab chooser.");
        })}>
          Choose tabs to open
        </button>
      ) : <>
      <div className="chooser">
      <div>
      <div className="row"><strong>Saved snapshots</strong>
        <button onClick={() => run("Refreshing…", refresh)}>Refresh</button>
      </div>
      <label className="day">Day
        <select value={day} onChange={e => {
          setDay(e.target.value);
          setPreview(undefined);
          setSelected([]);
        }}>
          <option value="">Latest from each device</option>
          {day && !days.some(([key]) => key === day) && <option value={day}>{day}</option>}
          {days.map(([key, savedAt]) => <option key={key} value={key}>{formatDay(savedAt)}</option>)}
        </select>
      </label>
      {!day && sources?.length === 0 && <p>No snapshots yet.</p>}
      {day && !dayEntries.length && <p>No snapshots for this day.</p>}
      <div className="sources">{day
        ? dayEntries.map(entry => (
          <button key={entry.id} aria-pressed={entry.id === preview?.id} onClick={() => void showHistory(entry)}>
            {entry.name}{entry.deviceId === auth?.deviceId && " (this device)"}
            <small>{entry.count} tabs · {new Date(entry.savedAt).toLocaleTimeString()}</small>
          </button>
        ))
        : sources?.map(source => (
          <button key={source.deviceId} aria-pressed={source.deviceId === preview?.id}
            onClick={() => void showLatest(source)}>
            {source.name}{source.deviceId === auth?.deviceId && " (this device)"}
            <small>{source.count} tabs · {new Date(source.savedAt).toLocaleString()}</small>
          </button>
        ))}</div>
      </div>
      <div>
      {preview ? <>
        {!preview.encrypted && <p className="warn detail">Legacy unencrypted snapshot from before E2EE.</p>}
        <p className="summary">
          <strong>{preview.name}, {formatDay(preview.savedAt)}</strong>
          <small>{fresh.length} new · {rows.filter(row => row.open).length} open now · {rows.filter(row => row.checked).length} checked</small>
        </p>
        <div className="toolbar">
          <label><input type="checkbox" disabled={!fresh.length}
            checked={fresh.length > 0 && fresh.every(row => selected.includes(row.index))}
            onChange={e => setSelected(e.target.checked ? fresh.map(row => row.index) : [])} /> Select all new</label>
          <label><input type="checkbox" checked={onlyNew} onChange={e => {
            setOnlyNew(e.target.checked);
            setSelected([]);
          }} /> Show only new</label>
          <input
            className="search"
            type="search"
            value={query}
            placeholder="Search title or URL"
            onChange={e => setQuery(e.target.value)}
          />
        </div>
        <div className="links">
          {visible.map((row, i) => {
            const group = row.tab.group === undefined ? undefined : preview.groups[row.tab.group];
            const startsGroup = group && row.tab.group !== visible[i - 1]?.tab.group;
            return <Fragment key={row.index}>
              {startsGroup && <div className="group" data-color={group.color}>{group.title || "Unnamed group"}</div>}
              <label className={group && "grouped"} data-color={group?.color}>
                <input type="checkbox" checked={selected.includes(row.index)}
                  onChange={e => setSelected(e.target.checked
                    ? [...selected, row.index] : selected.filter(n => n !== row.index))} />
                <span>{row.tab.title || new URL(row.tab.url).hostname}
                  {row.open && <em className="tag ok">Open now</em>}
                  {row.checked && <em className="tag">Checked</em>}
                  <small dir="ltr">{row.tab.url}</small></span>
              </label>
            </Fragment>;
          })}
          {!visible.length && <p>{needle ? "No tabs match that search." : "Every tab here is already open or checked."}</p>}
        </div>
        <div className="actions">
          <button className="primary" disabled={!selected.length} onClick={() => void run("Opening…", openSelected)}>Open selected ({selected.length})</button>
          <button disabled={!selected.length} onClick={() => void run("Updating…", async () => {
            setCheckedHashes(new Set(await setChecked(selectedRows.map(row => row.hash), !allChecked)));
            setSelected([]);
          })}>{allChecked ? "Unmark checked" : "Mark checked"}</button>
        </div>
      </> : <p className="hint">Choose a snapshot to compare it with the tabs open in this browser.</p>}
      </div>
      </div>
      </>}
      {layout === "page" && sources?.some(s => s.deviceId === auth?.deviceId) && !pending &&
        <button onClick={() => {
          if (confirm("Delete this device’s latest snapshot and all its dated history from the API and pause auto-sync?")) void run("Deleting…", async state => {
            await deleteSnapshot(state);
            await toggleAutoSync(false);
            setMessage("Deleted this device’s snapshots and paused auto-sync.");
            await refresh(state);
          });
        }}>Delete my snapshots</button>}
    </fieldset>
    <div role="status">{message || busy}</div>
    {error && <div role="alert" className="error">{error}</div>}
  </section>;
}

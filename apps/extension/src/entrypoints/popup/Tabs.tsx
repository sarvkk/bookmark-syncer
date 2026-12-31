import { useEffect, useState } from "react";
import { browser } from "#imports";
import { TabUploadSchema, type TabSource, type TabUpload } from "@syncer/shared";
import { ApiError, deleteSnapshot, listSources, readSnapshot, uploadTabs } from "../../lib/api-client";
import { connected, loadState, type SyncState } from "../../lib/storage";
import { captureTabs, CaptureError, restoreTabs, sendTabs } from "../../lib/tabs";

function pendingKey(state: SyncState) {
  return ["pendingTabs", state.apiUrl, state.userId, state.deviceId].join(":");
}

export function Tabs() {
  const [auth, setAuth] = useState<SyncState>();
  const [pending, setPending] = useState<TabUpload | null>(null);
  const [sources, setSources] = useState<TabSource[]>();
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof readSnapshot>>>();
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState("Loading…");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    async function init() {
      const state = await loadState();
      if (!connected(state)) throw new Error();
      const key = pendingKey(state);
      const local = (await browser.storage.local.get(key))[key];
      if (!live) return;
      if (local) setPending(TabUploadSchema.parse(local));
      setAuth(state);
      try {
        const rows = await listSources(state);
        if (live) setSources(rows);
      } catch {
        if (live) setError("Cannot load sources. Check your connection and refresh.");
      }
    }
    void init().catch(() => {
      if (live) setError("Cannot read local tab state. Reopen the popup.");
    }).finally(() => { if (live) setBusy(""); });
    return () => { live = false; };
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
        "Action unconfirmed. Check the connection and refresh.");
    } finally {
      setBusy("");
    }
  }

  async function store(state: SyncState, value: TabUpload | null) {
    const key = pendingKey(state);
    if (value) await browser.storage.local.set({ [key]: value });
    else await browser.storage.local.remove(key);
    setPending(value);
  }

  async function refresh(state: SyncState) {
    setPreview(undefined);
    setSources(undefined);
    try {
      setSources(await listSources(state));
    } catch {
      setError("Could not refresh sources. Check your connection and refresh.");
    }
  }

  async function save(state: SyncState) {
    const upload = pending ?? await captureTabs(browser.tabs);
    const savedAt = await sendTabs(upload, value => store(state, value), data => uploadTabs(state, data));
    setMessage(`Saved ${upload.tabs.length} tabs at ${new Date(savedAt).toLocaleString()}.`);
    setBusy("Refreshing…");
    await refresh(state);
  }

  return <section className="tabs">
    <p className="hint">Saving replaces this device’s snapshot. The API and paired devices can read full URLs and titles, including query strings. Private and non-web tabs are skipped.</p>
    <fieldset disabled={!!busy || !auth}>
      {pending && busy !== "Uploading…" ? <>
        <p className="warn">Upload unconfirmed. {pending.tabs.length} tabs kept locally for retry.</p>
        <button onClick={() => run("Uploading…", save)}>Retry upload</button>
        <button onClick={() => run("Discarding…", state => store(state, null))}>Discard local copy</button>
      </> : <button className="primary" onClick={() => run("Uploading…", save)}>{busy === "Uploading…" ? "Saving…" : "Save open tabs"}</button>}
      <div className="row"><strong>Saved snapshots</strong>
        <button onClick={() => run("Refreshing…", refresh)}>Refresh</button>
      </div>
      {sources?.length === 0 && <p>No snapshots yet.</p>}
      <div className="sources">{sources?.map(source => (
        <button key={source.deviceId} aria-pressed={source.deviceId === preview?.deviceId}
          onClick={() => run("Loading tabs…", async state => {
            setPreview(undefined);
            setSelected([]);
            setPreview(await readSnapshot(state, source.deviceId));
          })}>
          {source.name}{source.deviceId === auth?.deviceId && " (this device)"}
          <small>{source.count} tabs · {new Date(source.savedAt).toLocaleString()}</small>
        </button>
      ))}</div>
      {preview && <>
        <div className="row">
          <label><input type="checkbox" checked={selected.length === preview.tabs.length}
            onChange={e => setSelected(e.target.checked ? preview.tabs.map((_, i) => i) : [])} /> Select all</label>
          <button disabled={!selected.length} onClick={() => run("Opening…", async () => {
            const opened = await restoreTabs(browser.tabs, preview.tabs.filter((_, i) => selected.includes(i)));
            setMessage(`Opened ${opened} of ${selected.length} in new tabs.`);
            setSelected([]);
          })}>Open selected ({selected.length})</button>
        </div>
        <div className="links">{preview.tabs.map((tab, i) => (
          <label key={i}><input type="checkbox" checked={selected.includes(i)}
            onChange={e => setSelected(e.target.checked ? [...selected, i] : selected.filter(n => n !== i))} />
            <span>{tab.title || new URL(tab.url).hostname}<small dir="ltr">{tab.url}</small></span>
          </label>
        ))}</div>
      </>}
      {sources?.some(s => s.deviceId === auth?.deviceId) && !pending &&
        <button onClick={() => {
          if (confirm("Delete this device’s saved snapshot from the API?")) void run("Deleting…", async state => {
            await deleteSnapshot(state);
            setMessage("Deleted this device’s snapshot.");
            await refresh(state);
          });
        }}>Delete my snapshot</button>}
    </fieldset>
    <div role="status">{message || busy}</div>
    {error && <div role="alert" className="error">{error}</div>}
  </section>;
}

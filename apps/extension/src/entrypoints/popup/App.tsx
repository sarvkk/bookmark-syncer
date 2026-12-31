import { useCallback, useEffect, useState } from "react";
import { browser } from "#imports";
import { InvitationSchema, type Invitation } from "@syncer/shared";
import type { StatusResponse } from "../../lib/messages";
import { getBrowserAdapter } from "../../adapters";
import { Tabs } from "./Tabs";

export function App() {
  const [name, setName] = useState("");
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [code, setCode] = useState("");
  const [invite, setInvite] = useState<Invitation>();
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string>();

  const refresh = useCallback(async () => {
    const response = await browser.runtime.sendMessage({ type: "GET_STATUS" });
    setStatus(response as StatusResponse);
  }, []);

  useEffect(() => {
    void refresh();
    const interval = setInterval(() => void refresh(), 2000);
    return () => clearInterval(interval);
  }, [refresh]);

  async function onConnect() {
    if (!code.trim() || !name.trim()) return;
    setConnecting(true);
    setConnectError(undefined);
    const response = (await browser.runtime.sendMessage({
      type: "CONNECT",
      code: code.trim(), name: name.trim(),
    })) as StatusResponse | undefined;
    setCode("");
    setConnecting(false);
    if (response) {
      setStatus(response);
    } else {
      await refresh();
    }
    if (response && !response.connected) {
      setConnectError(response.connectError ?? response.lastError ?? "connection failed");
    }
  }

  async function onSyncNow() {
    const response = await browser.runtime.sendMessage({ type: "SYNC_NOW" });
    setStatus(response as StatusResponse);
  }

  function statusLine(): { label: string; className: string } {
    if (!status?.connected) return { label: "Not connected", className: "muted" };
    if (status.status === "error") return { label: "Error", className: "error" };
    if (status.lastError && status.status === "idle") return { label: "Offline", className: "warn" };
    if (status.status === "syncing") return { label: "Syncing…", className: "ok" };
    return { label: "Connected", className: "ok" };
  }

  const line = statusLine();
  const library = getBrowserAdapter().id === "firefox" ? "Zen" : "Helium";
  const blocked = status?.legacy && status.pendingCount > 0;

  return (
    <main className="popup">
      <h1>{status?.connected ? "Open tabs" : "Pair this browser"}</h1>

      {!status?.connected ? (
        <section className="setup">
          {status?.legacy && <p className="warn">
            Export and review this profile’s bookmarks before pairing again.
            {blocked && ` Keep this profile intact. Resolve its ${status.pendingCount} pending changes or pair a clean profile.`}
          </p>}
          <p className="hint">Use the operator’s first code or choose <strong>Pair another browser</strong> on a paired installation.</p>
          <label htmlFor="name">Device name</label>
          <input id="name" maxLength={128} value={name} placeholder={`${library} on Ubuntu`}
            onChange={event => setName(event.target.value)} />
          <label htmlFor="code">One-time pairing code</label>
          <input
            id="code"
            type="password" autoComplete="off"
            placeholder="Paste invitation"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void onConnect();
            }}
          />
          <button onClick={() => void onConnect()} disabled={blocked || connecting || !code.trim() || !name.trim()}>
            {connecting ? "Connecting…" : "Connect"}
          </button>
          {connectError ? <p className="error detail">{connectError}</p> : null}
          <p className="hint">Connect merges this profile into the {library} bookmark library at {status?.apiUrl}. Tabs transfer manually between browsers.</p>
        </section>
      ) : (
        <>
          <strong>{status.deviceName}</strong>
          <p className="hint">{status.apiUrl}</p>
          <Tabs />
          <details>
            <summary>{library} bookmarks · <span className={line.className}>{line.label}</span> · {status.pendingCount} pending</summary>
            <p>Last sync {formatTime(status.lastSyncAt)}</p>

            {status.lastError ? <p className="error detail">{status.lastError}</p> : null}

            <button onClick={() => void onSyncNow()} disabled={status.status === "syncing"}>
              Sync now
            </button>
          </details>
          <button onClick={async () => {
            setInvite(undefined);
            setConnectError(undefined);
            try {
              setInvite(InvitationSchema.parse(await browser.runtime.sendMessage({ type: "INVITE" })));
            } catch {
              setConnectError("Could not create invitation.");
            }
          }}>Pair another browser</button>
          {invite && invite.expiresAt > Date.now() && (
            <p style={{ overflowWrap: "anywhere", userSelect: "text" }}>
              Single use until {new Date(invite.expiresAt).toLocaleTimeString()}<br />
              <code>{invite.code}</code>
            </p>
          )}
          {connectError && <p className="error detail">{connectError}</p>}
        </>
      )}
    </main>
  );
}

function formatTime(timestamp?: number): string {
  if (!timestamp) return "never";
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return new Date(timestamp).toLocaleString();
}

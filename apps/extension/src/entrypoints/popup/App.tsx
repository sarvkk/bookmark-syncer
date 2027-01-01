import { useCallback, useEffect, useState } from "react";
import { browser } from "#imports";
import {
  InvitationSchema,
  MIN_PASSPHRASE_LENGTH,
  type Invitation,
} from "@syncer/shared";
import type { StatusResponse } from "../../lib/messages";
import { getBrowserAdapter } from "../../adapters";
import { Tabs } from "./Tabs";

export function App({ layout = "popup" }: { layout?: "popup" | "page" }) {
  const [name, setName] = useState("");
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [code, setCode] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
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

  async function onSetupEncryption() {
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
      setConnectError(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setConnectError("Passphrases do not match.");
      return;
    }
    setConnecting(true);
    setConnectError(undefined);
    const response = (await browser.runtime.sendMessage({
      type: "SETUP_ENCRYPTION",
      passphrase,
    })) as StatusResponse | undefined;
    setConnecting(false);
    if (response) {
      setStatus(response);
      if (response.encryption === "unlocked") {
        setPassphrase("");
        setConfirmPassphrase("");
      } else {
        setConnectError(response.connectError ?? response.lastError ?? "encryption setup failed");
      }
    } else {
      await refresh();
    }
  }

  async function onUnlockEncryption() {
    if (!passphrase) return;
    setConnecting(true);
    setConnectError(undefined);
    const response = (await browser.runtime.sendMessage({
      type: "UNLOCK_ENCRYPTION",
      passphrase,
    })) as StatusResponse | undefined;
    setConnecting(false);
    if (response) {
      setStatus(response);
      if (response.encryption === "unlocked") {
        setPassphrase("");
      } else {
        setConnectError(response.connectError ?? response.lastError ?? "unlock failed");
      }
    } else {
      await refresh();
    }
  }

  async function onSyncNow() {
    const response = await browser.runtime.sendMessage({ type: "SYNC_NOW" });
    setStatus(response as StatusResponse);
  }

  function statusLine(): { label: string; className: string } {
    if (!status?.connected) return { label: "Not connected", className: "muted" };
    if (status.encryption !== "unlocked") return { label: "Locked", className: "warn" };
    if (status.status === "error") return { label: "Error", className: "error" };
    if (status.lastError && status.status === "idle") return { label: "Offline", className: "warn" };
    if (status.status === "syncing") return { label: "Syncing…", className: "ok" };
    return { label: "Connected", className: "ok" };
  }

  const line = statusLine();
  const library = getBrowserAdapter().id === "firefox" ? "Zen" : "Helium";
  const blocked = status?.legacy && status.pendingCount > 0;

  const heading = !status?.connected
    ? "Pair this browser"
    : status.encryption === "setup"
      ? "Set up encryption"
      : status.encryption === "locked"
        ? "Unlock encryption"
        : layout === "page"
          ? "Choose tabs to open"
          : "Open tabs";

  return (
    <main className={layout === "page" ? "page" : "popup"}>
      <h1>{heading}</h1>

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
          <p className="hint">All bookmarks and tabs are end-to-end encrypted before leaving your browser. Server: {status?.apiUrl}</p>
        </section>
      ) : status.encryption === "setup" ? (
        <section className="setup">
          <p className="hint">
            Create a strong passphrase ({MIN_PASSPHRASE_LENGTH}+ characters) to encrypt all bookmarks and open tabs.
            The server never sees it and <strong>cannot recover your data</strong> if you forget it.
          </p>
          <label htmlFor="passphrase">Encryption passphrase</label>
          <input
            id="passphrase"
            type="password"
            autoComplete="new-password"
            placeholder={`At least ${MIN_PASSPHRASE_LENGTH} characters`}
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
          <label htmlFor="confirm">Confirm passphrase</label>
          <input
            id="confirm"
            type="password"
            autoComplete="new-password"
            placeholder="Repeat passphrase"
            value={confirmPassphrase}
            onChange={(event) => setConfirmPassphrase(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void onSetupEncryption();
            }}
          />
          <button
            className="primary"
            onClick={() => void onSetupEncryption()}
            disabled={connecting || passphrase.length < MIN_PASSPHRASE_LENGTH || !confirmPassphrase}
          >
            {connecting ? "Deriving key…" : "Enable encryption & sync"}
          </button>
          {connectError ? <p className="error detail">{connectError}</p> : null}
        </section>
      ) : status.encryption === "locked" ? (
        <section className="setup">
          <p className="hint">
            Enter your account’s encryption passphrase to unlock <strong>{status.deviceName}</strong> and start syncing.
          </p>
          <label htmlFor="unlock-passphrase">Encryption passphrase</label>
          <input
            id="unlock-passphrase"
            type="password"
            autoComplete="current-password"
            placeholder="Enter passphrase"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void onUnlockEncryption();
            }}
          />
          <button
            className="primary"
            onClick={() => void onUnlockEncryption()}
            disabled={connecting || !passphrase}
          >
            {connecting ? "Unlocking…" : "Unlock & sync"}
          </button>
          {connectError ? <p className="error detail">{connectError}</p> : null}
        </section>
      ) : (
        <>
          <div className="row">
            <strong>{status.deviceName}</strong>
            <span className="badge ok">E2EE</span>
          </div>
          {layout === "popup" && <p className="hint">{status.apiUrl}</p>}
          <Tabs status={status} onStatusChange={setStatus} layout={layout} />
          {layout === "popup" && <>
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
          </>}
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

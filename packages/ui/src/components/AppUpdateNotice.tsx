import { useEffect, useRef, useState } from "react";
import { type AppUpdate, checkForUpdate, installUpdate, updateClient, updateFailureMessage } from "../app-update.ts";
import { isTauriRuntime } from "../runtime.ts";
import { clientBuildMetadata, versionDetails } from "../version.ts";
import { currentClientKind } from "../viewconfig.ts";

const CHECK_INTERVAL_MS = 60 * 60 * 1000;

// Checks on launch, then hourly while the app is open or when it returns to the foreground.
export function AppUpdateNotice() {
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  const [installing, setInstalling] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const dismissed = useRef<string | null>(null);
  const client = updateClient(currentClientKind(), isTauriRuntime());
  const installed = versionDetails(clientBuildMetadata(), currentClientKind(), isTauriRuntime()).version;

  useEffect(() => {
    if (!client || installing) return;
    let active = true;
    let checkedAt = 0;
    const check = async () => {
      if (document.hidden || Date.now() - checkedAt < CHECK_INTERVAL_MS) return;
      checkedAt = Date.now();
      const found = await checkForUpdate(client, installed);
      if (active && found && found.version !== dismissed.current) setUpdate(found);
    };
    void check();
    const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [client, installed, installing]);

  if (!client || !update) return null;

  const install = async () => {
    setInstalling(true);
    setFailure(null);
    const code = await installUpdate(client, update);
    if (code === null) return; // The desktop app is relaunching.
    setFailure(updateFailureMessage(code));
    setInstalling(false);
  };

  return (
    <section className="app-update" aria-label="App update">
      <div>
        <strong>Version {update.version} is available</strong>
        {installing && <p role="status">Downloading and verifying the update…</p>}
        {failure && <p role="alert">{failure}</p>}
      </div>
      <div className="app-update-actions">
        <button
          type="button"
          className="toggle"
          disabled={installing}
          onClick={() => {
            dismissed.current = update.version;
            setUpdate(null);
            setFailure(null);
          }}
        >
          Later
        </button>
        <button type="button" className="toggle toggle-on" disabled={installing} onClick={() => void install()}>
          {client === "android" ? "Update" : "Update and restart"}
        </button>
      </div>
    </section>
  );
}

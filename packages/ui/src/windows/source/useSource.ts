import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SourceTarget } from "@unimux/daemon-protocol";
import { errorText } from "../../agentClient/client";
import type { SourceClient } from "./window";

export function useSource(client: SourceClient, target: SourceTarget, visible: boolean) {
  useEffect(() => visible ? client.retain() : undefined, [client, visible]);
  const connection = useSyncExternalStore(client.listen, client.getConnection);
  const [view, setView] = useState<{ handle?: string; revision: number; error?: string }>({ revision: 0 });
  useEffect(() => {
    setView({ revision: 0 });
    if (!visible || connection.phase !== "ready") return;
    let active = true;
    let release: (() => void) | undefined;
    void client.request("git.open", target).then(({ handle }) => {
      const close = () => { void client.request("git.close", { handle }).catch(() => {}); };
      if (!active) { close(); return; }
      const unlisten = client.onHandleChanged("git.changed", handle, () =>
        setView(previous => ({ handle, revision: previous.revision + 1 })));
      release = () => { unlisten(); close(); };
      setView({ handle, revision: 0 });
    }, error => { if (active) setView({ revision: 0, error: errorText(error) }); });
    return () => { active = false; release?.(); };
  }, [client, target, visible, connection]);
  return { ...view, error: view.error ?? connection.error };
}

// The resource identifies displayed data; the loader exists only while its Git handle is live.
export function useSourceRead<T>(resource: unknown, load: (() => Promise<T>) | undefined, revision: number) {
  const [result, setResult] = useState<{ resource?: unknown; value?: T; error?: string }>({});
  const refresh = useRef<() => void>(undefined);
  useEffect(() => {
    if (!load) return;
    let active = true;
    let reading = false;
    let dirty = false;
    async function read() {
      dirty = true;
      if (reading) return;
      reading = true;
      while (active && dirty) {
        dirty = false;
        try {
          const value = await load!();
          if (active) setResult({ resource, value });
        } catch (error) {
          if (active) setResult({ resource, error: errorText(error) });
        }
      }
      reading = false;
    }
    refresh.current = read;
    return () => { active = false; refresh.current = undefined; };
  }, [load, resource]);
  useEffect(() => { refresh.current?.(); }, [load, resource, revision]);
  return result.resource === resource ? result : {};
}

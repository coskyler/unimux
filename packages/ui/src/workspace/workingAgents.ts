import { sessionKey, type HostRegistry } from "../agentClient/hosts";
import type { WindowRecord, WindowRegistry, WindowSession } from "../windows/registry";
import type { Workspace } from "../workspaces";

type Counts = ReadonlyMap<string, number>;
type Update = { request: true } | { observer: string; counts: Counts };

function equal(a: Counts, b: Counts) {
  return a.size === b.size && [...a].every(([id, count]) => b.get(id) === count);
}

export class WorkspaceWorkingAgents {
  private boards = new Map<string, Set<string>>();
  private sessions = new Map<string, { working: boolean; release(): void }>();
  private targets = new WeakMap<WindowRecord, WindowSession | undefined>();
  private local?: Counts;
  private visible: Counts = new Map();
  private owners = new Map<string, string>();
  private peers = new Map<string, Counts>();
  private channel?: BroadcastChannel;

  constructor(private hosts: HostRegistry, private registry: WindowRegistry,
    private changed: (counts: Counts) => void, private label?: string) {
    if (!label) return;
    this.channel = new BroadcastChannel("unimux.workspace-working");
    this.channel.onmessage = ({ data }: MessageEvent<Update>) => {
      if ("request" in data) this.broadcast();
      else if ([...this.owners.values()].includes(data.observer)) {
        this.peers.set(data.observer, data.counts);
        this.publish();
      }
    };
  }

  reconcile(boards: ReadonlyMap<string, Record<string, WindowRecord>>, workspaces: readonly Workspace[]) {
    const next = new Map<string, Set<string>>();
    const wanted = new Map<string, WindowSession>();
    for (const [workspace, records] of boards) {
      const ids = new Set<string>();
      for (const record of Object.values(records)) {
        if (!this.targets.has(record)) this.targets.set(record, this.registry.resolve(record)?.session);
        const target = this.targets.get(record);
        if (!target) continue;
        const key = sessionKey(target.hostId, target.id);
        ids.add(key);
        wanted.set(key, target);
      }
      next.set(workspace, ids);
    }
    this.boards = next;

    const owners = new Map(workspaces.flatMap(w => !boards.has(w.id) && w.observer ? [[w.id, w.observer] as const] : []));
    const request = [...owners].some(([id, owner]) => this.owners.get(id) !== owner);
    this.owners = owners;
    const peers = new Set(owners.values());
    for (const peer of this.peers.keys()) if (!peers.has(peer)) this.peers.delete(peer);
    if (request) this.channel?.postMessage({ request: true } satisfies Update);

    for (const [key, session] of this.sessions) {
      if (wanted.has(key)) continue;
      session.release();
      this.sessions.delete(key);
    }
    for (const [key, { hostId, id }] of wanted) {
      if (this.sessions.has(key)) continue;
      const client = this.hosts.client(hostId);
      const release = client.retain();
      const isWorking = () => {
        const view = client.getSession(id);
        return (view.phase === "ready" || view.phase === "syncing") && view.data?.workState === "working";
      };
      const session = { working: isWorking(), release() { stop(); release(); } };
      const stop = client.follow(id, () => {
        const next = isWorking();
        if (session.working === next) return;
        session.working = next;
        this.updateLocal();
      });
      this.sessions.set(key, session);
    }
    this.updateLocal();
  }

  private updateLocal() {
    const counts = new Map<string, number>();
    for (const [workspace, ids] of this.boards) {
      let count = 0;
      for (const id of ids) if (this.sessions.get(id)?.working) count++;
      if (count) counts.set(workspace, count);
    }
    if (!this.local || !equal(counts, this.local)) {
      this.local = counts;
      this.broadcast();
    }
    this.publish();
  }

  private broadcast() {
    if (this.label && this.local) this.channel?.postMessage({ observer: this.label, counts: this.local } satisfies Update);
  }

  private publish() {
    const result = new Map(this.local);
    for (const [workspace, owner] of this.owners) {
      const count = this.peers.get(owner)?.get(workspace);
      if (count) result.set(workspace, count);
    }
    if (equal(result, this.visible)) return;
    this.visible = result;
    this.changed(result);
  }

  dispose() {
    this.channel?.close();
    for (const session of this.sessions.values()) session.release();
  }
}

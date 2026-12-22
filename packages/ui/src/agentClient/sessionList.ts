import type { SessionListCursor, SessionListEntry } from "@unimux/daemon-protocol";
import type { AgentClient } from "./client";

const pageSize = 100;
type Snapshot = { sessions?: SessionListEntry[]; error?: string };

function recent(entries: Iterable<SessionListEntry>) {
  return Array.from(entries).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** One catalog watch per host, shared by all open lists. */
export class SessionList {
  private listeners = new Set<() => void>();
  private snapshot: Snapshot = {};
  private watching = false;
  private loading?: { rows: Map<string, SessionListEntry>; done: Promise<void> };

  constructor(private client: AgentClient) {}

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) void this.refresh();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      if (this.client.getConnection().phase === "ready") {
        void this.client.request("sessions.watch", { enabled: false }).catch(() => {});
      }
      this.disconnected();
      this.snapshot = {};
    };
  };

  disconnected() {
    this.watching = false;
    this.loading = undefined;
  }

  changed(entry: SessionListEntry) {
    this.loading?.rows.set(entry.id, entry);
    const current = this.snapshot.sessions;
    if (current) this.publish({ sessions: recent([entry, ...current.filter(row => row.id !== entry.id)]) });
  }

  refresh = (): Promise<void> => {
    if (this.loading) return this.loading.done;
    if (!this.listeners.size || this.client.getConnection().phase !== "ready") return Promise.resolve();
    const rows = new Map<string, SessionListEntry>();
    const done = this.read(rows);
    this.loading = { rows, done };
    return done;
  };

  private async read(rows: Map<string, SessionListEntry>) {
    try {
      if (!this.watching) {
        await this.client.request("sessions.watch", { enabled: true });
        if (this.loading?.rows !== rows) return;
        this.watching = true;
      }
      let before: SessionListCursor | undefined;
      for (;;) {
        const page = await this.client.request("sessions.list", { before, limit: pageSize });
        if (this.loading?.rows !== rows) return;
        // A notification can update a row while another page is in flight.
        for (const entry of page) if (!rows.has(entry.id)) rows.set(entry.id, entry);
        if (page.length < pageSize) break;
        const { id, createdAt } = page.at(-1)!;
        before = { id, createdAt };
      }
      this.publish({ sessions: recent(rows.values()) });
    } catch (error) {
      if (this.loading?.rows === rows) this.publish({ ...this.snapshot, error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (this.loading?.rows === rows) this.loading = undefined;
    }
  }

  private publish(snapshot: Snapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

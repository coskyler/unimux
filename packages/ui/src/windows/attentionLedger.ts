// Only this serializable part of a notice crosses webviews. AbortSignals,
// subscriptions and focus animations stay with the webview that owns them.
export interface NoticeState {
  workspaceId: string;
  unread: string[];
  source?: string;
  active?: string[];
  cursor?: number;
}
export interface NoticeRecord {
  id: string;
  revision: number;
  state: NoticeState | null;
}
export interface NoticeTransport {
  snapshot(): Promise<NoticeRecord[]>;
  listen(receive: (record: NoticeRecord) => void): Promise<() => void>;
  write(id: string, revision: number, state: NoticeState | null, owner?: string): Promise<NoticeRecord & { outcome: "saved" | "conflict" | "retired" }>;
}
export interface PreviewNotices {
  states: Record<string, NoticeState>;
  scheduleSave(): void;
}
type Update = (before: NoticeState | null) => NoticeState | null;

interface NoticeConnection {
  starting?: Promise<void>;
  ready?: boolean;
  unlisten?: () => void;
  retry?: ReturnType<typeof setTimeout>;
}

export class AttentionLedger {
  private records = new Map<string, NoticeRecord>();
  private pending = new Map<string, { change: Update; owner?: string }[]>();
  private projected = new Map<string, NoticeState>();
  private running = new Map<string, Promise<boolean>>();
  private connection?: NoticeConnection;

  constructor(private changed: (id: string) => void, private transport?: NoticeTransport, private preview?: PreviewNotices, initial: NoticeRecord[] = []) {
    // The bootstrap snapshot is visible on the first render. Once subscribed, reconcile
    // against a fresh snapshot to include changes made while this webview mounted.
    for (const { id, state } of initial) if (state) this.projected.set(id, state);
  }

  get(id: string) { return this.projected.get(id); }
  entries() { return this.projected.entries(); }

  start() {
    if (!this.transport) {
      for (const [id, state] of Object.entries(this.preview?.states ?? {})) this.project(id, state);
      return;
    }
    const connection: NoticeConnection = this.connection ??= {};
    if (connection.ready) return;
    return connection.starting ??= this.connect(this.transport, connection).finally(() => { connection.starting = undefined; });
  }

  private async connect(transport: NoticeTransport, connection: NoticeConnection) {
    try {
      if (!connection.unlisten) {
        const unlisten = await transport.listen(record => {
          if (connection === this.connection) this.receive(record);
        });
        if (connection !== this.connection) { unlisten(); return; }
        connection.unlisten = unlisten;
      }
      const snapshot = await transport.snapshot();
      if (connection !== this.connection) return;
      for (const record of snapshot) this.receive(record);
      connection.ready = true;
      for (const id of new Set([...this.projected.keys(), ...this.records.keys(), ...this.pending.keys()])) this.rebase(id);
      for (const id of this.pending.keys()) void this.flush(id);
    } catch { if (connection === this.connection) this.scheduleRetry(); }
  }

  update(id: string, change: Update, owner?: string) {
    const before = this.get(id) ?? null;
    const after = change(before);
    if (before === after && (!this.transport || this.connection?.ready)) return;
    if (this.transport) {
      const queue = this.pending.get(id) ?? [];
      queue.push({ change, owner });
      this.pending.set(id, queue);
    }
    // Seeded tabs already have a baseline even while the post-subscription snapshot is in flight.
    if (this.transport && !this.connection?.ready && !before) return;
    if (this.preview) {
      if (after) this.preview.states[id] = after;
      else delete this.preview.states[id];
      this.preview.scheduleSave();
    }
    this.project(id, after);
    if (this.connection?.ready) void this.flush(id);
  }

  private project(id: string, state: NoticeState | null) {
    if (state === (this.get(id) ?? null)) return;
    if (state) this.projected.set(id, state);
    else this.projected.delete(id);
    this.changed(id);
  }

  private receive(record: NoticeRecord) {
    if ((this.records.get(record.id)?.revision ?? -1) >= record.revision) return;
    this.records.set(record.id, record);
    if (this.connection?.ready) this.rebase(record.id);
  }

  private rebase(id: string) {
    let next = this.records.get(id)?.state ?? null;
    for (const { change } of this.pending.get(id) ?? []) next = change(next);
    this.project(id, next);
  }

  async settle() {
    if (!this.transport || !this.pending.size) return true;
    if (!this.connection?.ready) await this.start();
    if (!this.connection?.ready) return false;
    while (this.pending.size) {
      const saved = await Promise.all([...this.pending.keys()].map(id => this.flush(id)));
      if (!saved.every(Boolean)) return false;
    }
    return true;
  }

  private flush(id: string) {
    const current = this.running.get(id);
    if (current) return current;
    // Register the write before its broadcast can enqueue another change.
    const write = Promise.resolve().then(() => this.writePending(id)).then(saved => {
      this.running.delete(id);
      if (saved && this.connection?.ready && this.pending.has(id)) void this.flush(id);
      return saved;
    });
    this.running.set(id, write);
    return write;
  }

  private async writePending(id: string) {
    if (!this.transport || !this.connection?.ready) return false;
    try {
      const queue = this.pending.get(id);
      while (queue?.length && this.connection?.ready) {
        const before = this.records.get(id);
        const revision = before?.revision ?? 0;
        const state = before?.state ?? null;
        const { change, owner } = queue[0]!;
        const next = change(state);
        if (state === next) { queue.shift(); continue; }
        const result = await this.transport.write(id, revision, next, owner);
        if (result.outcome !== "conflict") queue.shift();
        this.receive(result);
        this.rebase(id);
      }
      if (!queue?.length) { this.pending.delete(id); this.rebase(id); }
      return true;
    } catch { this.scheduleRetry(); return false; }
  }

  private scheduleRetry() {
    const connection = this.connection;
    if (!connection || connection.retry) return;
    connection.retry = setTimeout(() => {
      connection.retry = undefined;
      if (connection.ready) for (const id of this.pending.keys()) void this.flush(id);
      else void this.start();
    }, 1000);
  }

  dispose() {
    const connection = this.connection;
    this.connection = undefined;
    clearTimeout(connection?.retry);
    connection?.unlisten?.();
    // The next binding gets a new snapshot. Keep local edits until the host accepts them.
    this.records.clear();
  }
}

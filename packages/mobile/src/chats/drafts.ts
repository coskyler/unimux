import { readAgentState, type AgentState, type ChatBinding } from "@unimux/ui/chat";

export type Draft = { key: string; state: AgentState };

function hasWork(state: AgentState) {
  return !!(state.draft || state.pending || state.withdrawal || state.questionDraft || state.attachments?.length);
}

export function sessionId(state: AgentState) {
  return state.mode === "session" ? state.sessionId : state.pending?.clientMessageId;
}

// Store only unsent work and the open chat's pointer. A key survives the
// transition from setup to a created session, including an ambiguous send.
export class Drafts {
  private readonly prefix: string;
  private readonly records = new Map<string, AgentState>();
  active?: Draft;
  error?: string;

  constructor(owner: string, hostId: string) {
    this.prefix = "unimux.mobile." + JSON.stringify([owner, hostId]) + ".";
    let current: string | null;
    let names: string[];
    try {
      current = localStorage.getItem(this.prefix + "current");
      names = Object.keys(localStorage);
    } catch {
      this.error = "Saved drafts could not be read on this device.";
      return;
    }
    for (const name of names) {
      if (!name.startsWith(this.prefix + "draft.")) continue;
      const key = name.slice(this.prefix.length);
      try {
        const state = readAgentState(JSON.parse(localStorage.getItem(name)!));
        if (state) {
          if (key === current) this.active = { key, state };
          if (hasWork(state) || key === current) this.records.set(key, state);
        }
      } catch { this.error = "A saved draft could not be read."; }
    }
  }

  list(): Draft[] {
    return Array.from(this.records, ([key, state]) => ({ key, state })).filter(draft => hasWork(draft.state));
  }

  open(state: AgentState, key?: string) {
    const id = sessionId(state);
    // Storage can recover after another draft for this session was edited in memory.
    const saved = key ? { key, state: this.records.get(key) ?? state }
      : id && this.list().find(draft => sessionId(draft.state) === id);
    if (saved && saved.key === this.active?.key) return;
    this.leave();
    this.save(saved || { state, key: key ?? "draft." + crypto.getRandomValues(new Uint32Array(4)).join("-") });
  }

  leave(discard = false) {
    const draft = this.active;
    if (!draft) return;
    this.active = undefined;
    try {
      localStorage.removeItem(this.prefix + "current");
      if (discard || !hasWork(draft.state)) {
        localStorage.removeItem(this.prefix + draft.key);
        this.records.delete(draft.key);
      }
    } catch { this.error = "Could not update saved drafts on this device."; }
  }

  private save(draft: Draft) {
    this.records.set(draft.key, draft.state);
    this.active = draft;
    try {
      localStorage.setItem(this.prefix + draft.key, JSON.stringify(draft.state));
      localStorage.setItem(this.prefix + "current", draft.key);
      this.error = undefined;
      return true;
    } catch {
      this.error = "Cannot save this draft. Free space on your device before sending.";
      return false;
    }
  }

  binding(draft: Draft, changed: () => void): ChatBinding {
    const current = () => this.active?.key === draft.key ? this.active : undefined;
    return {
      savedState: draft.state,
      setSavedState: update => {
        const record = current();
        if (!record) return false;
        const state = update(record.state);
        if (record.state === state) return true;
        const persisted = this.save({ ...record, state });
        changed();
        return persisted;
      },
      runTask: work => work(async () => {
        const record = current();
        if (!record) throw new Error("Chat closed.");
        if (this.error && !this.save(record)) throw new Error(this.error);
      }),
    };
  }
}

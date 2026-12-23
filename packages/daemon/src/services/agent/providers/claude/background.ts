import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BackgroundKind, BackgroundWork } from "@unimux/daemon-protocol";
import { BackgroundWorkTracker } from "../background.js";

type Task = {
  id: string; run?: string; key: string; kind: BackgroundKind; title: string;
  toolId?: string; originTurnId?: string; command?: string; ambient?: boolean;
};

function kind(type?: string): BackgroundKind {
  switch (type) {
    case "local_agent": return "subagent";
    case "local_bash": return "command";
    case "local_workflow": return "workflow";
    case "monitor": case "local_monitor": return "monitor";
    default: return "other";
  }
}

/** Claude sends a replacement roster and separate terminal notifications. An
 * empty roster may precede the notification, so absence is not completion. */
export class ClaudeBackgroundWork {
  private readonly tracker: BackgroundWorkTracker;
  private readonly tasks = new Map<string, Task>();

  constructor(emit: ((work: BackgroundWork) => void) | undefined,
    private readonly nativeStop: () => ((taskId: string) => Promise<void>) | undefined,
  ) { this.tracker = new BackgroundWorkTracker(emit); }

  observe(message: SDKMessage, origin: (toolId: string) => { turnId?: string; command?: string } | undefined) {
    if (message.type !== "system") return;
    switch (message.subtype) {
      case "task_started": {
        const task = this.identify(message.task_id, message.run_id, true);
        if (!task) return;
        const source = message.tool_use_id ? origin(message.tool_use_id) : undefined;
        Object.assign(task, { kind: kind(message.task_type), title: message.description || task.title,
          ...(message.tool_use_id && { toolId: message.tool_use_id }),
          ...(source?.turnId && { originTurnId: source.turnId }), ...(source?.command && { command: source.command }),
          ambient: !!(message.ambient || message.skip_transcript) });
        if (message.is_backgrounded && !task.ambient) this.show(task, "running");
        return;
      }
      case "background_tasks_changed": {
        if (!Array.isArray(message.tasks)) return;
        const present = new Set<string>();
        for (const row of message.tasks) {
          if (typeof row.task_id !== "string" || !row.task_id) continue;
          const task = this.identify(row.task_id, row.run_id, true);
          if (!task) {
            // A late row from an earlier run is not evidence the current run disappeared.
            const current = this.tasks.get(row.task_id);
            if (current) present.add(current.key);
            continue;
          }
          task.ambient = !!row.ambient;
          if (task.ambient) {
            this.tracker.settle(task.key, "unconfirmed");
            continue;
          }
          present.add(task.key);
          task.kind = kind(row.task_type);
          if (typeof row.description === "string" && row.description) task.title = row.description;
          this.link(task, origin);
          this.show(task, "running", undefined, "resume");
        }
        for (const [key, entry] of this.tracker.active()) {
          if (entry.work.status === "running" && !present.has(key)) this.tracker.settle(key, "finishing");
        }
        return;
      }
      case "task_progress": {
        const task = this.identify(message.task_id, message.run_id, false);
        if (!task || task.ambient || !this.tracker.get(task.key)) return;
        this.link(task, origin);
        const status = this.tracker.get(task.key)!.status;
        if (status === "running" || status === "finishing") this.show(task, status, message.summary || message.description);
        return;
      }
      case "task_updated": {
        const task = this.identify(message.task_id, message.run_id, false);
        if (!task || task.ambient) return;
        if (message.patch.description) task.title = message.patch.description;
        this.link(task, origin);
        const status = message.patch.status;
        if (status === "completed" || status === "failed" || status === "killed") {
          this.tracker.settle(task.key, status === "killed" ? "interrupted" : status, message.patch.error);
        } else if (message.patch.is_backgrounded || this.tracker.get(task.key)?.status === "running") {
          this.show(task, "running");
        }
        return;
      }
      case "task_notification": {
        const task = this.identify(message.task_id, message.run_id, false);
        const work = task && this.tracker.get(task.key);
        if (!task || task.ambient || !work || message.ambient || message.skip_transcript) return;
        const status = message.status === "stopped" ? "interrupted" : message.status;
        this.tracker.observe(task.key, { ...work, status, progress: message.summary || work.progress });
        return work.id;
      }
    }
  }

  private link(task: Task, origin: (toolId: string) => { turnId?: string; command?: string } | undefined) {
    const source = task.toolId ? origin(task.toolId) : undefined;
    task.originTurnId ??= source?.turnId;
    task.command ??= source?.command;
  }

  private identify(id: string, run: string | undefined, create: boolean): Task | undefined {
    if (!id) return;
    const previous = this.tasks.get(id);
    if (previous && (!run || run === previous.run || !previous.run)) {
      if (!previous.run && run) previous.run = run;
      return previous;
    }
    if (!create || previous?.run && run && run < previous.run) return;
    if (previous) this.tracker.settle(previous.key, "unconfirmed");
    const task: Task = { id, run, key: JSON.stringify([id, run ?? null]), kind: "other", title: "Background task" };
    this.tasks.set(id, task);
    if (this.tasks.size > 2048) {
      const oldest = [...this.tasks.entries()].find(([, entry]) => !this.tracker.get(entry.key) || !["running", "finishing"].includes(this.tracker.get(entry.key)!.status));
      if (oldest && oldest[0] !== id) this.tasks.delete(oldest[0]);
    }
    return task;
  }

  private show(task: Task, status: "running" | "finishing", progress?: string, reactivation?: "resume") {
    const stop = this.nativeStop();
    this.tracker.observe(task.key, { kind: task.kind, title: task.title, status, originTurnId: task.originTurnId, command: task.command, progress },
      stop ? async () => {
        if (this.tasks.get(task.id) !== task || this.tracker.get(task.key)?.status !== "running") throw new Error("Background task is no longer running");
        await stop(task.id);
      } : undefined, reactivation);
  }
  stop(id: string) { return this.tracker.stop(id); }
  close() { this.tracker.close(); }
}

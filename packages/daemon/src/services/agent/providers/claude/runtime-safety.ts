import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

const SCHEDULE_TOOLS = new Set(["CronCreate", "CronDelete", "ScheduleWakeup"]);

// Like Paseo, track the process-local roster and protect completion
// notifications and session-only schedules separately from that roster.
export class ClaudeRuntimeSafety {
  private inventorySupported = false;
  private idle = false;
  private roster = new Map<string, { run_id?: string; ambient?: boolean }>();
  private readonly awaitingNotifications = new Map<string, string | undefined>();
  private scheduled = false;
  private scheduleUnknown = false;

  submitted(text: string): void {
    this.idle = false;
    if (/^\s*\/loop(?:\s|$)/.test(text)) this.scheduleUnknown = true;
  }

  observe(message: SDKMessage): void {
    if (message.type === "result") {
      // The local SDK emits a result per turn. A newer session-state frame, if
      // present, takes precedence as the runtime moves into other work.
      this.idle = true;
    } else if (message.type === "assistant") {
      if (message.message.content.some((block) => block.type === "tool_use" && SCHEDULE_TOOLS.has(block.name))) {
        this.scheduleUnknown = true;
      }
    } else if (message.type === "system") {
      switch (message.subtype) {
        case "init":
          this.idle = false;
          this.inventorySupported ||= supportsRoster(message.claude_code_version);
          break;
        case "session_state_changed":
          this.idle = message.state === "idle";
          break;
        case "status":
          if (message.status !== null) this.idle = false;
          break;
        case "background_tasks_changed": {
          this.inventorySupported = Array.isArray(message.tasks);
          if (!this.inventorySupported) break;
          // A completion can arrive before its run leaves the roster.
          // Only newly visible runs create a notification obligation.
          for (const task of message.tasks) {
            const previous = this.roster.get(task.task_id);
            if (task.ambient) this.awaitingNotifications.delete(task.task_id);
            else if (!previous || previous.ambient || previous.run_id !== task.run_id) {
              this.awaitingNotifications.set(task.task_id, task.run_id);
            }
          }
          this.roster = new Map(message.tasks.map(task => [task.task_id, task]));
          break;
        }
        case "task_notification": {
          if (!this.awaitingNotifications.has(message.task_id)) break;
          const runId = this.awaitingNotifications.get(message.task_id);
          if (runId && message.run_id && runId !== message.run_id) break;
          this.awaitingNotifications.delete(message.task_id);
          // A delivered notification can start a continuation after the roster empties.
          this.idle = false;
          break;
        }
      }
    }
  }

  observeSchedules(schedules: unknown): void {
    if (!Array.isArray(schedules)) return;
    this.scheduled = schedules.length > 0;
    this.scheduleUnknown = false;
  }

  canRelease(): boolean {
    return this.inventorySupported && this.idle && !this.roster.size &&
      this.awaitingNotifications.size === 0 && !this.scheduled && !this.scheduleUnknown;
  }
}

function supportsRoster(version: string | undefined): boolean {
  const [major, minor, patch] = (version?.match(/^(\d+)\.(\d+)\.(\d+)(?:$|\s)/)?.slice(1) ?? []).map(Number);
  if (major === undefined || minor === undefined || patch === undefined) return false;
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 292)));
}

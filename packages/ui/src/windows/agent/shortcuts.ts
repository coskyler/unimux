export const agentShortcuts = {
  submit: { label: "Send or steer", binding: "Enter" },
  queue: { label: "Queue follow-up", binding: "CmdOrCtrl+Enter" },
  stop: { label: "Stop turn", binding: "Escape" },
  clearDraft: { label: "Clear draft", binding: "Ctrl+C" },
};

export const agentShortcutGroup = {
  label: "Agent window",
  commands: agentShortcuts,
};

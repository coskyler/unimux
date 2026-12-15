import type { LoginContext } from "./types.js";

// A Windows child receives the first case-insensitive match. Remove inherited
// spellings before assigning profile settings, including mixed-case overrides.
export function loginEnvironment(context: LoginContext | undefined, overrides: NodeJS.ProcessEnv, inherited = process.env) {
  if (!context?.directory) return { ...inherited };
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (!/^(CODEX_|OPENAI_|ANTHROPIC_|CLAUDECODE$|CLAUDE_)/i.test(name)) env[name] = value;
  }
  return { ...env, ...overrides };
}

import { rpcError } from "@unimux/daemon-protocol";
import { RpcError } from "../errors.js";

const catalog = {
  identify: { args: "[--json]", description: "List tabs displaying this session.", enabled: true, sessionOnly: true },
  tree: { args: "[--all] [--json]", description: "Show the workspace layout. Use --all outside a session.", enabled: true, sessionOnly: false },
  tasks: { args: "[--json]", description: "List this session’s background work.", enabled: true, sessionOnly: true },
  "tasks wait": { args: "TASK_ID", description: "Mark a terminal whose exit you are waiting for.", enabled: false, sessionOnly: true },
  "tasks unwait": { args: "TASK_ID", description: "Withdraw the wait and leave the terminal running.", enabled: false, sessionOnly: true },
  "open source": {
    args: "[--cwd DIR] [--title TITLE] [--ref REV | --from ENDPOINT --to ENDPOINT] [--path FILE] [--sidebar open|closed] [--pane WORKSPACE/GROUP] [--placement within|right|below] [--json]",
    description: "Open files or a diff beside the caller. Outside a session, pass --pane. Endpoints: Git refs, index, workingTree, emptyTree. Use ref:NAME to disambiguate.",
    enabled: true, sessionOnly: false,
  },
};

export type CliCommand = keyof typeof catalog;
export type CliOverrides = Partial<Record<CliCommand, boolean>>;

function available(command: CliCommand, overrides: CliOverrides | undefined) {
  const definition = catalog[command];
  return (!definition.sessionOnly || overrides !== undefined) && (overrides?.[command] ?? definition.enabled);
}

export function commandHelp(overrides?: CliOverrides, prefix = "") {
  const commands = (Object.keys(catalog) as CliCommand[]).filter(command =>
    available(command, overrides) && (!prefix || command === prefix || command.startsWith(prefix + " ")));
  if (!commands.length) {
    if (prefix) throw new RpcError(rpcError.unavailable, "No available commands match. Run unimux --help.");
    return "No Unimux commands are available in this session.";
  }
  return commands.map(command => {
    const { args, description } = catalog[command];
    return `unimux ${command} ${args}\n  ${description}`;
  }).join("\n");
}

export class CliCommands {
  constructor(private readonly overridesForSession: (sessionId: string) => CliOverrides) {}

  help(sessionId?: string, prefix?: string) {
    return commandHelp(sessionId ? this.overridesForSession(sessionId) : undefined, prefix);
  }

  require(command: CliCommand, sessionId?: string) {
    const overrides = sessionId ? this.overridesForSession(sessionId) : undefined;
    if (!available(command, overrides)) {
      throw new RpcError(rpcError.unavailable, sessionId
        ? `unimux ${command} is unavailable for this session’s provider.`
        : `Run unimux ${command} from a managed agent session.`);
    }
  }
}

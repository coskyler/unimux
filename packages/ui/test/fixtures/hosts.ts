import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as base } from "@playwright/test";
import type { HostCatalog } from "@unimux/daemon-protocol";
import { workspaceStorage } from "./workspaceStorage";

interface Ready {
  device: { port: number };
  discovery: { token: string; url: string };
}

export async function machine(root: string, name: string) {
  const home = join(root, name);
  await mkdir(join(home, "checkout"), { recursive: true });
  const child = fork(new URL("../../../daemon/dist/test/fixtures/ui-host.js", import.meta.url), [name], {
    execArgv: [],
    env: { ...process.env, HOME: home, USERPROFILE: home, UNIMUX_DATA_DIR: join(home, ".unimux-test") },
  });
  let id = 0;
  const pending = new Map<number, (reply: { result?: unknown; error?: string }) => void>();
  const response = <T>(id: number) => new Promise<T>((resolve, reject) => {
    pending.set(id, ({ result, error }) => {
      pending.delete(id);
      if (error) reject(new Error(error));
      else resolve(result as T);
    });
  });
  child.on("message", (reply: { id: number; result?: unknown; error?: string }) => pending.get(reply.id)?.(reply));
  child.on("exit", code => {
    for (const reply of pending.values()) reply({ error: name + " daemon exited with " + code });
  });
  function rpc<T = unknown>(method: string, params?: unknown, peers?: object[]) {
    const value = response<T>(++id);
    child.send({ id, method, params, peers });
    return value;
  }
  return {
    home, rpc, ...await response<Ready>(0),
    async crash() {
      const exited = once(child, "exit");
      if (!child.kill("SIGKILL")) throw new Error("Failed to stop " + name);
      await exited;
    },
    async close() {
      if (!child.connected) return;
      const exited = once(child, "exit");
      child.disconnect();
      await exited;
    },
  };
}

// Exercise the real frame protocol through the same loopback endpoint as the Tauri bridge.
function installBridge({ token, url, home }: Ready["discovery"] & { home: string }) {
  const sockets = new Map<number, WebSocket>();
  let next = 0;
  class Channel {
    constructor(public send: (packet: object) => void) {}
  }
  const desktop = location.search === "?desktop";
  const activeId = "home", label = "Laptop-main";
  let revision = 0;
  const workspaces = [{ id: activeId, name: "Home", observer: label }];
  Object.assign(window, { __TAURI__: {
    window: { getCurrentWindow: () => desktop ? { label, setTitle: async () => {} } : undefined },
    ...(desktop && { event: { listen: async () => () => {} } }),
    core: {
      Channel,
      async invoke(command: string, args: {
        messages: Channel; version: number; connectionId: number; hostId?: string; frame: string;
        patch?: { workspace?: { board: unknown } }; id?: string; revision?: number; value?: unknown;
      }) {
        if (desktop && command.startsWith("desktop_")) {
          if (command === "desktop_bootstrap") return {
            shell: { activeId, workspaces, sidebarVisible: true }, revision,
            board: JSON.parse(localStorage.getItem("desktop-board") ?? '{"windows":{}}'),
          };
          if (command === "desktop_save") {
            if (args.patch?.workspace) localStorage.setItem("desktop-board", JSON.stringify(args.patch.workspace.board));
            return ++revision;
          }
          if (command === "desktop_workspaces") return workspaces;
          if (command === "desktop_layout_catalog") return { open: [activeId], closed: [] };
          if (command === "desktop_attention_snapshot") return [];
          if (command === "desktop_attention_write") return {
            id: args.id, revision: args.revision! + 1, state: args.value ?? null, outcome: "saved",
          };
          return;
        }
        if (command === "agent_home_directory") return home;
        if (command === "agent_open_external_link") {
          window.sessionStorage.setItem("openedLink", (args as { url?: string }).url ?? "");
          return;
        }
        if (command === "agent_disconnect") return sockets.get(args.connectionId)?.close();
        if (command === "agent_send") return sockets.get(args.connectionId)!.send(args.frame);
        if (command !== "agent_connect") throw new Error("Unexpected native call " + command);
        const connectionId = ++next;
        const { messages, version, hostId } = args;
        return new Promise((resolve, reject) => {
          const socket = new WebSocket(url);
          sockets.set(connectionId, socket);
          socket.onclose = () => {
            sockets.delete(connectionId);
            messages.send({ type: "closed" });
            reject(new Error("Closed during handshake"));
          };
          socket.onopen = () => socket.send(JSON.stringify({
            jsonrpc: "2.0", id: 0, method: "hello", params: { token, version, hostId },
          }));
          socket.onmessage = event => {
            const { result, error } = JSON.parse(event.data);
            if (error || result.hostId !== hostId || result.version !== version) {
              reject(new Error(error?.message || "Host mismatch"));
              socket.close();
              return;
            }
            socket.onmessage = e => messages.send({ type: "frame", frame: e.data });
            resolve({ connectionId });
          };
        });
      },
    },
  } });
}

type Machine = Awaited<ReturnType<typeof machine>>;
export const test = base.extend<{
  hosts: { laptop: Machine; server: Machine; join(): Promise<HostCatalog>; refresh(): Promise<HostCatalog>; restartServer(): Promise<HostCatalog> };
}>({
  storageState: workspaceStorage,
  hosts: async ({ context }, use) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "unimux-ui-hosts-")));
    await using resources = new AsyncDisposableStack();
    resources.defer(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const laptop = await machine(root, "Laptop");
    resources.defer(() => laptop.close());
    let server = await machine(root, "Server");
    resources.defer(() => server.close());
    await context.addInitScript(installBridge, { ...laptop.discovery, home: laptop.home });
    const joinNetwork = async () => {
      await server.rpc("hosts.update", { enabled: true }, [laptop.device]);
      await server.rpc("hosts.update", { sharing: true });
      return laptop.rpc<HostCatalog>("hosts.update", { enabled: true }, [server.device]);
    };
    await use({
      laptop, get server() { return server; }, join: joinNetwork,
      async restartServer() {
        await server.close();
        server = await machine(root, "Server");
        return joinNetwork();
      },
      refresh: () => laptop.rpc<HostCatalog>("hosts.refresh"),
    });
  },
});

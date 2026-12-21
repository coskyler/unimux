import { on, once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket } from "ws";
import { MessageFrames, messageFrames, PROTOCOL_VERSION, type BackgroundWork, type DesktopResults, type HostResults, type MethodParameters } from "@unimux/daemon-protocol";
import { readConfig } from "../config.js";
import type { Discovery } from "../transport/auth.js";

type CliResults = DesktopResults & HostResults & {
  "cli.help": string;
  "session.background.list": BackgroundWork[];
  "session.background.await": null;
};

export async function daemonRequest<M extends keyof CliResults>(method: M, params: MethodParameters<M>,
  dataDir = readConfig().dataDir): Promise<CliResults[M]> {
  const path = join(dataDir, "discovery.json");
  const discovery: Discovery = JSON.parse(await readFile(path, "utf8").catch(() => { throw new Error("Cannot read daemon discovery at " + path); }));
  const socket = new WebSocket(discovery.url, { handshakeTimeout: 5000 });
  try {
    await once(socket, "open");
    const frames = new MessageFrames();
    let nextId = 0;
    async function call(method: string, params: unknown): Promise<unknown> {
      const id = ++nextId;
      const replies = on(socket, "message", { close: ["close"] });
      for (const frame of messageFrames(JSON.stringify({ jsonrpc: "2.0", id, method, params }))) socket.send(frame);
      for await (const [data] of replies) {
        const reply = frames.accept(data.toString()) as { id: number; result: unknown; error?: { message: string } } | undefined;
        if (reply?.id !== id) continue;
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
      throw new Error("Daemon disconnected.");
    }
    await call("hello", { token: discovery.token, version: PROTOCOL_VERSION });
    return await call(method, params) as CliResults[M];
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.syscall === "connect" && (failure.code === "EPERM" || failure.code === "EACCES")) {
      throw new Error("The shell denied the connection to the local Unimux daemon. Use the provider’s normal permission flow for this command.");
    }
    throw error;
  } finally { socket.close(); }
}

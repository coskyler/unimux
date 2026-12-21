import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Accept, Device, NetworkStatus, Tailnet, TailnetConnection } from "./network.js";

const executable = fileURLToPath(new URL("../../bin/unimux-tailnet" + (process.platform === "win32" ? ".exe" : ""), import.meta.url));

function identity({ id, userId }: Device) { return { id, userId }; }

interface Ticket { port: number; secret: string }
interface Incoming extends Ticket { peer: string; address: string }

// Leave any bytes following the helper's proof buffered for the HTTP parser.
export async function claim(ticket: Ticket, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  const key = Buffer.from(ticket.secret, "hex");
  if (key.length !== 64) throw new Error("Invalid Tailscale ticket.");
  const socket = createConnection({ host: "127.0.0.1", port: ticket.port });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const ready = Promise.withResolvers<Socket>();
  function read() {
    const proof = socket.read(32);
    if (!proof) return;
    socket.off("readable", read);
    if (proof.length !== 32 || !timingSafeEqual(proof, key.subarray(32))) {
      ready.reject(new Error("Invalid Tailscale helper proof."));
    } else ready.resolve(socket);
  }
  function fail() { ready.reject(new Error("Tailscale stream unavailable.")); }
  socket.on("readable", read).once("close", fail).on("error", fail);
  deadline.addEventListener("abort", fail, { once: true });
  socket.write(key.subarray(0, 32));
  try {
    return await ready.promise;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    socket.off("readable", read).off("close", fail).off("error", fail);
    socket.on("error", () => socket.destroy());
    deadline.removeEventListener("abort", fail);
  }
}

function environment() {
  // In particular, never inherit TS_AUTHKEY, TSNET_FORCE_LOGIN, proxy
  // overrides, provider credentials or an outside control server.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "ProgramData",
    "TMPDIR", "TEMP", "TMP", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

type Reply = { id: number; event?: string; error?: string; result?: unknown };
type Command = [file: string, ...args: string[]];

export function embedded(dataDir: string, port: number, command: Command = [executable]): Tailnet {
  return {
    open(changed) {
      const [file, ...args] = command;
      const child = spawn(file, [...args, "--dir", join(dataDir, "tailnet"), "--name", "unimux-" + hostname(), "--port", String(port)],
        { env: environment(), windowsHide: true });
      return new Helper(child, port, changed);
    },
  };
}

class Helper implements TailnetConnection {
  private readonly lifetime = new AbortController();
  private readonly exited = Promise.withResolvers<void>();
  private readonly pending = new Map<number, (reply: Reply) => void>();
  private listener?: { id: number; accept: Accept };
  private sequence = 0;

  constructor(private child: ChildProcessWithoutNullStreams, private port: number, private changed: () => void) {
    // Diagnostics can contain sign-in URLs. Only structured replies enter the daemon.
    child.stderr.resume();
    child.once("error", () => this.finish("Cannot start the Tailscale helper."));
    child.stdin.on("error", () => this.finish());
    child.once("close", () => { this.exited.resolve(); this.finish(); });
    createInterface({ input: child.stdout }).on("line", line => {
      try { this.receive(JSON.parse(line)); }
      catch { this.finish("Invalid response from the Tailscale helper."); }
    });
  }

  get closed() { return this.lifetime.signal.aborted; }

  private receive(reply: Reply) {
    if (this.closed) return;
    if (reply.event === "fatal") this.finish(reply.error);
    else if (reply.event === "changed") this.changed();
    else if (reply.event === "incoming") {
      const listener = this.listener;
      if (listener?.id !== reply.id) return;
      const ticket = reply.result as Incoming;
      void claim(ticket, this.lifetime.signal).then(socket => {
        if (!ticket.peer || !ticket.address || this.listener !== listener || this.closed) socket.destroy();
        else listener.accept(socket, ticket.address, ticket.peer);
      }).catch(() => {});
    } else this.pending.get(reply.id)?.(reply);
  }

  private finish(error = "Tailscale helper stopped.", notify = true) {
    if (this.closed) return;
    this.lifetime.abort();
    this.listener = undefined;
    for (const [id, done] of this.pending) done({ id, error });
    this.child.stdin.end();
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    void this.exited.promise.then(() => clearTimeout(kill));
    if (notify) this.changed();
  }

  close() {
    this.finish(undefined, false);
    return this.exited.promise;
  }

  private request<T>(op: string, params = {}, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Tailscale is off.");
      const id = ++this.sequence;
      function abort() { done({ id, error: "Tailscale request cancelled." }); }
      const done = (reply: Reply) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as T);
      };
      const timer = setTimeout(() => this.finish("Tailscale helper timed out."), op === "logout" ? 16000 : 12000);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, done);
      this.child.stdin.write(JSON.stringify({ id, op, ...params }) + "\n");
    });
  }

  async status(signal: AbortSignal) {
    const state = await this.request<NetworkStatus>("status", {}, signal);
    if (state.self) state.self.port = this.port;
    for (const peer of state.peers) peer.port = this.port;
    return state;
  }

  login() { return this.request<string>("login"); }
  logout() { return this.request<void>("logout"); }

  async dial(peer: Device, address: string, signal: AbortSignal) {
    const ticket = await this.request<Ticket>("dial", { device: identity(peer), address }, signal);
    return claim(ticket, AbortSignal.any([signal, this.lifetime.signal]));
  }

  async listen(self: Device, accept: Accept) {
    const sharing = this.request<void>("share", { device: identity(self) });
    const listener = this.listener = { id: this.sequence, accept };
    try { await sharing; }
    catch (error) {
      if (this.listener === listener) this.listener = undefined;
      throw error;
    }
    return async () => {
      if (this.listener !== listener) return;
      this.listener = undefined;
      if (!this.closed) await this.request<void>("unshare");
    };
  }
}

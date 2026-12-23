import { codexLaunch } from "./executable.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient, type JSONRPCParams } from "json-rpc-2.0";

const DEADLINE_MS = 15_000;

export type NativeRequest = (params: unknown, id: string | number | null) => unknown;
export type NativeNotification = (method: string, params: unknown, frameChars: number) => void;

// Codex uses newline framing and omits the JSON-RPC version on the wire.
// See Paseo's app-server-transport.ts for the bidirectional request/notification pattern.
export class CodexRpc {
  private readonly peer: JSONRPCServerAndClient;
  private readonly server = new JSONRPCServer();
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly exit = Promise.withResolvers<void>();
  private closing?: Promise<void>;
  private failure?: Error;
  private notification?: NativeNotification;
  private closedListener?: (error: Error) => void;
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");

  constructor(command: string, cwd: string, args: readonly string[] = ["app-server"], env?: NodeJS.ProcessEnv) {
    const launch = codexLaunch(command, args);
    this.child = spawn(launch.command, launch.args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    this.peer = new JSONRPCServerAndClient(this.server, new JSONRPCClient((frame) => {
      if (this.failure) return Promise.reject(this.failure);
      const { jsonrpc: _, ...native } = frame;
      return new Promise<void>((resolve, reject) => {
        this.child.stdin.write(JSON.stringify(native) + "\n", (error) => error ? reject(error) : resolve());
      });
    }), { errorListener: (message) => this.fail(new Error(message)) });

    this.child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.stdout.on("end", () => {
      if (this.buffer.length) {
        this.onLine(this.buffer + this.decoder.end());
        this.buffer = "";
      }
    });
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.stdout.on("error", (error) => this.fail(error));
    this.child.on("error", (error) => this.fail(error));
    this.child.on("close", (code, signal) => {
      this.fail(new Error(`Codex App Server exited (${signal ?? code ?? "unknown"})`));
      this.exit.resolve();
    });
  }

  get closed(): boolean {
    return this.failure !== undefined || this.closing !== undefined;
  }

  onClose(listener: (error: Error) => void): void {
    this.closedListener = listener;
    if (this.failure) listener(this.failure);
  }

  onNotification(listener: NativeNotification): void {
    this.notification = listener;
  }

  handle(method: string, handler: NativeRequest): void {
    this.server.addMethodAdvanced(method, async (request) => ({
      jsonrpc: "2.0",
      id: request.id ?? null,
      result: await handler(request.params, request.id ?? null),
    }));
  }

  async request(method: string, params?: JSONRPCParams): Promise<unknown> {
    if (this.failure) throw this.failure;
    return this.peer.timeout(DEADLINE_MS).request(method, params);
  }

  notify(method: string, params?: JSONRPCParams): void {
    this.peer.notify(method, params);
  }

  close(): Promise<void> {
    return this.closing ??= this.stop().catch(error => {
      this.closing = undefined;
      throw error;
    });
  }

  private async stop(): Promise<void> {
    this.fail(new Error("Codex App Server closed"));
    if (!this.child.stdin.writableEnded) this.child.stdin.end();
    const terminate = (signal: NodeJS.Signals) => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill(signal);
    };
    const graceful = setTimeout(() => terminate("SIGTERM"), 1500);
    const force = setTimeout(() => terminate("SIGKILL"), 2500);
    const deadline = Promise.withResolvers<never>();
    const unconfirmed = setTimeout(() => {
      // A launcher may have exited with a descendant still using its pipes.
      // Keep observing EOF for a later retry without keeping the daemon alive.
      if (this.child.stdout instanceof Socket) this.child.stdout.unref();
      this.child.unref();
      deadline.reject(new Error("Could not confirm Codex App Server shutdown"));
    }, 3500);
    try {
      await Promise.race([this.exit.promise, deadline.promise]);
    } finally {
      clearTimeout(graceful);
      clearTimeout(force);
      clearTimeout(unconfirmed);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.peer.rejectAllPendingRequests(error.message);
    this.closedListener?.(error);
    // A malformed frame or a broken pipe can leave the child alive.
    queueMicrotask(() => { void this.close().catch(() => {}); });
  }

  private onData(chunk: Buffer): void {
    if (this.failure) return;
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1 && !this.failure) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    if (!line.trim() || this.failure) return;
    try {
      const message = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown } | null;
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid Codex frame");
      if (typeof message.method === "string" && message.id === undefined) {
        this.notification?.(message.method, message.params, line.length);
      } else {
        // Requests from the agent can wait for a human. Keep draining stdout while they wait.
        void this.peer.receiveAndSend({ ...message, jsonrpc: "2.0" }).catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error("Codex RPC failed"));
        });
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("Invalid Codex frame"));
    }
  }
}

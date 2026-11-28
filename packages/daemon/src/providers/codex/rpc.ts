import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient, type JSONRPCParams } from "json-rpc-2.0";

const MAX_LINE_CHARS = 8 * 1024 * 1024;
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

  constructor(command: string, cwd: string, args: readonly string[] = ["app-server"]) {
    this.child = spawn(command, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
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
    return this.closing ??= this.stop();
  }

  private async stop(): Promise<void> {
    this.fail(new Error("Codex App Server closed"));
    this.child.stdin.end();
    const timer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    }, 1500);
    try {
      await this.exit.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.peer.rejectAllPendingRequests(error.message);
    this.closedListener?.(error);
    // A malformed frame or a broken pipe can leave the child alive.
    queueMicrotask(() => { void this.close(); });
  }

  private onData(chunk: Buffer): void {
    if (this.failure) return;
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1 && !this.failure) {
      if (newline > MAX_LINE_CHARS) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_LINE_CHARS) {
      this.buffer = "";
      this.fail(new Error("Codex App Server exceeded the JSON line limit"));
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

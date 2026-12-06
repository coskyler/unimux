import { rpcError } from "@unimux/daemon-protocol";
import { RpcError } from "../errors.js";

export type Handler = (params: unknown) => unknown;
export type SendNotification = (encoded: string) => void;

export interface RpcClient {
  handlers: Record<string, Handler>;
  close(): void;
}

export function notification(method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", method, params });
}

export function route<T>(
  schema: { safeParse(params: unknown): { success: true; data: T } | { success: false; error: {
    issues: readonly { message: string }[];
  } } },
  handle: (params: T) => unknown,
): Handler {
  return (params) => {
    const result = schema.safeParse(params);
    if (!result.success) throw new RpcError(rpcError.invalidParams, result.error.issues[0]?.message ?? "Invalid parameters");
    return handle(result.data);
  };
}

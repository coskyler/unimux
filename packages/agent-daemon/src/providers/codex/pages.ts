import type { CodexRpc } from "./rpc.js";

/** Native cursor pagination. Malformed or repeated cursors are an incomplete
 * inventory, not proof that a task or capability is absent. */
export async function* codexPages<T = unknown>(rpc: Pick<CodexRpc,"request">, method: string, params: Record<string, unknown>, limit = 64): AsyncGenerator<T[]> {
  let cursor: string | null = null;
  const seen = new Set<string | null>();
  do {
    if (seen.has(cursor)) throw new Error(method + " repeated a cursor");
    seen.add(cursor);
    const result = await rpc.request(method, { ...params, cursor, limit }) as { data?: T[]; nextCursor?: string | null } | undefined;
    if (!Array.isArray(result?.data) || (result.nextCursor !== null && (typeof result.nextCursor !== "string" || !result.nextCursor)))
      throw new Error(method + " returned an incomplete inventory");
    yield result.data;
    cursor = result.nextCursor;
  } while (cursor !== null);
}

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 512 * 1024;
export const MAX_OUTPUT_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_PROMPT_CHARS = 64 * 1024;

export const rpcError = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unauthorized: -32001,
  version: -32002,
  notFound: -32004,
  conflict: -32009,
  unavailable: -32010,
} as const;

/** Logical RPC messages are independent of the bounded WebSocket/desktop frames.
 * A transfer is contiguous and ordered on its authenticated connection. */
const CHUNK_CHARS = 64 * 1024;
export function* messageFrames(message: string): Generator<string> {
  if (message.length <= CHUNK_CHARS) { yield message; return; }
  for (let offset = 0; offset < message.length; offset += CHUNK_CHARS) {
    yield JSON.stringify({ fragment: message.slice(offset, offset + CHUNK_CHARS), offset, final: offset + CHUNK_CHARS >= message.length });
  }
}

export class MessageFrames {
  private parts: string[] = [];
  private offset = 0;
  accept(frame: string, authenticated = true): unknown {
    const parsed = JSON.parse(frame);
    if (parsed && typeof parsed === "object" && "fragment" in parsed) {
      if (!authenticated || typeof parsed.fragment !== "string" || !parsed.fragment.length ||
          parsed.fragment.length > CHUNK_CHARS || parsed.offset !== this.offset || typeof parsed.final !== "boolean") {
        this.reset();
        throw new Error("Invalid message fragment");
      }
      this.parts.push(parsed.fragment);
      this.offset += parsed.fragment.length;
      if (!parsed.final) return undefined;
      const message = this.parts.join("");
      this.reset();
      return JSON.parse(message);
    }
    if (this.offset) { this.reset(); throw new Error("Incomplete message transfer"); }
    return parsed;
  }
  reset() { this.parts = []; this.offset = 0; }
}

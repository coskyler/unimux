import { isPreviewMedia } from "@unimux/daemon-protocol";
import { lookup } from "mime-types";

export function detectFileMime(name:string, hint:string, header:Buffer): string {
  const detected = detectedMime(header);
  const guessed = lookup(name) || hint.toLowerCase();
  // Container audio is not a video preview. Native-media claims must come
  // from inspected bytes, never a browser MIME hint or filename alone.
  if (detected && !(detected === "video/mp4" && guessed.startsWith("audio/"))) return detected;
  if (isPreviewMedia(guessed) || guessed === "application/pdf") return "application/octet-stream";
  return /^[a-z0-9!#$&^_.+\-]+\/[a-z0-9!#$&^_.+\-]+$/.test(guessed) && guessed.length <= 100 ? guessed : "application/octet-stream";
}

export function detectedMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6))) return "image/gif";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (data.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  if (data.toString("ascii", 4, 8) === "ftyp") return data.toString("ascii", 8, 12) === "qt  " ? "video/quicktime" : "video/mp4";
  if (data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && data.includes(Buffer.from("webm"))) return "video/webm";
}

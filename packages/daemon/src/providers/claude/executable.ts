import { createRequire } from "node:module";
import { isAbsolute } from "node:path";

const require = createRequire(import.meta.url);

export function claudeExecutable(override = process.env.UNIMUX_CLAUDE_PATH): string {
  if (override) {
    if (!isAbsolute(override)) throw new Error("UNIMUX_CLAUDE_PATH must be an absolute path to the Claude Code executable");
    return override;
  }

  // Resolve the SDK's platform package from the SDK, so pnpm's optional
  // dependency layout works alongside npm's. Give Windows the native .exe.
  const sdkRequire = createRequire(require.resolve("@anthropic-ai/claude-agent-sdk"));
  const { platform, arch } = process;
  const linux = platform === "linux";
  const header = linux ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header : undefined;
  const libc = linux && !header?.glibcVersionRuntime ? "-musl" : "";
  const name = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}${libc}`;
  try {
    return sdkRequire.resolve(`${name}/claude${platform === "win32" ? ".exe" : ""}`);
  } catch (error) {
    throw new Error("Claude Code executable unavailable. Install SDK optional dependencies or set UNIMUX_CLAUDE_PATH", { cause: error });
  }
}

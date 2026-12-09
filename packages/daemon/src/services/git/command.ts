import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";

export function gitStream(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: Buffer) {
  return Readable.from((async function* () {
    const child = spawn("git", ["--literal-pathspecs", "-C", cwd, ...args], {
      windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const errors: Buffer[] = [];
    child.stderr.on("data", chunk => errors.push(chunk));
    const finished = once(child, "close").then(([code]) => ({ code }), (error: Error) => ({ error }));
    child.stdin.on("error", () => {}); // Git may reject the request before consuming stdin.
    child.stdin.end(input);
    try {
      for await (const chunk of child.stdout) yield chunk as Buffer;
      const result = await finished;
      if ("error" in result) throw result.error;
      if (result.code !== 0) throw new Error(Buffer.concat(errors).toString().trim() || "Git could not complete this operation");
    } finally {
      if (child.exitCode === null) child.kill();
    }
  })(), { objectMode: false });
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: Buffer) {
  return buffer(gitStream(cwd, args, env, input));
}

export async function gitLine(cwd: string, args: string[]) {
  return (await git(cwd, args)).toString().replace(/\r?\n$/, "");
}

export function records(data: Buffer) {
  return data.length ? data.toString().replace(/\0$/, "").split("\0") : [];
}

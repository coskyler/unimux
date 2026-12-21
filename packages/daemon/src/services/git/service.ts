import { randomUUID } from "node:crypto";
import { SourceExports } from "./exports.js";
import { preview } from "./preview.js";
import { gitMethods, rpcError, type SourceFile } from "@unimux/daemon-protocol";
import { RpcError, errorMessage } from "../../errors.js";
import { notification, route, type RpcClient, type SendNotification } from "../../transport/rpc.js";
import { SourceRepository } from "./repository.js";
import { watchSource } from "./watch.js";

async function file(repo: SourceRepository, path: string, previousPath?: string): Promise<SourceFile> {
  if (repo.target.diff) return { kind: "patch", patch: (await repo.diff(["--patch"], path, previousPath)).toString() };
  return preview(path, await repo.blob(path));
}

export function createGitService() {
  const files = new SourceExports();
  function connect(send: SendNotification, remote = false): RpcClient {
    const views = new Map<string, { repo: SourceRepository; stop(): void }>();
    let closed = false;
    const view = (id: string) => {
      const result = views.get(id);
      if (!result) throw new Error("Source view expired");
      return result.repo;
    };
    const methods = {
      "git.resolve": route(gitMethods["git.resolve"], async target => (await SourceRepository.open(target)).target),
      "git.open": route(gitMethods["git.open"], async target => {
        const repo = await SourceRepository.open(target);
        const handle = randomUUID();
        const stop = await watchSource(repo, () => send(notification("git.changed", { handle })));
        if (closed) { stop(); throw new Error("Source viewer disconnected"); }
        views.set(handle, { repo, stop });
        return { handle };
      }),
      "git.close": route(gitMethods["git.close"], ({ handle }) => {
        views.get(handle)?.stop();
        views.delete(handle);
      }),
      "git.changes": route(gitMethods["git.changes"], ({ handle }) => view(handle).changes()),
      "git.directory": route(gitMethods["git.directory"], ({ handle, path }) => view(handle).directory(path)),
      "git.file": route(gitMethods["git.file"], ({ handle, path, previousPath }) => file(view(handle), path, previousPath)),
      "git.external": route(gitMethods["git.external"], async ({ handle, path, side }) => {
        const repo = view(handle);
        if (Boolean(side) !== Boolean(repo.target.diff)) throw new Error("Choose a side of the comparison");
        const blob = await repo.blob(path, side && repo.target.diff?.[side]);
        await files.open(path, blob);
      }),
    } satisfies Record<keyof typeof gitMethods, unknown>;
    const shared: (keyof typeof methods)[] = ["git.resolve", "git.open", "git.close", "git.directory", "git.changes", "git.file"];
    const handlers = remote ? shared.map(key => [key, methods[key]] as const) : Object.entries(methods);
    return {
      handlers: Object.fromEntries(handlers.map(([key, handler]) => [key, async (params: unknown) => {
        try { return await handler(params); }
        catch (error) { if (error instanceof RpcError) throw error; throw new RpcError(rpcError.unavailable, errorMessage(error)); }
      }])),
      close() { closed = true; for (const entry of views.values()) entry.stop(); views.clear(); },
    };
  }
  return { connect, close: () => files.close() };
}

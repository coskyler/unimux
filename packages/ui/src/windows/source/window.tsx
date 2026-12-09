import { lazy, Suspense } from "react";
import { sourcePath, sourceTarget, type SourceTarget, type GitResults, type MethodParameters } from "@unimux/daemon-protocol";
import { defineWindow, isObject } from "../registry";

export interface SourceClient {
  request<M extends keyof GitResults>(method: M, params: MethodParameters<M>): Promise<GitResults[M]>;
  onHandleChanged(method: "git.changed", handle: string, listener: () => void): () => void;
  listen(listener: () => void): () => void;
  getConnection(): { phase: string; error?: string };
}
export type SourceViewerLaunch = SourceTarget & ({ ref?: never } | { diff?: never }) & { title: string; path?: string; sidebarOpen?: boolean };
export type SourceState = { title: string; target: SourceTarget; path?: string; sidebarOpen: boolean };
const Viewer = lazy(() => import("./SourceViewer"));

export function createSourceWindow(client: SourceClient) {
  const definition = defineWindow<SourceState>({
    kind: "source", version: 1, title: "Source Viewer",
    getTitle: state => state.title,
    readState(value) {
      if (!isObject(value) || typeof value.title !== "string" || !value.title.trim() || typeof value.sidebarOpen !== "boolean") return;
      const target = sourceTarget.safeParse(value.target);
      if (!target.success || (value.path !== undefined && !sourcePath.safeParse(value.path).success)) return;
      return value as SourceState;
    },
    Component: props => <Suspense fallback={null}><Viewer {...props} client={client} /></Suspense>,
  });
  return {
    kind: definition.kind, resolve: definition.resolve,
    async create({ title, path, sidebarOpen = true, ...source }: SourceViewerLaunch) {
      // Pin named refs before saving the record, including when the tab opens in the background.
      const target = await client.request("git.resolve", source);
      return definition.create({ title, target, sidebarOpen, ...(path !== undefined && { path }) });
    },
  };
}

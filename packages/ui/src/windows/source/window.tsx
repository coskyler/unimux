import "./source.css";
import { lazy, Suspense } from "react";
import { hostRef, readHostId, type HostRegistry } from "../../agentClient/hosts";
import { LOCAL_HOST, sourcePath, sourceTarget, type SourceViewerLaunch, type SourceTarget, type GitResults, type MethodParameters } from "@unimux/daemon-protocol";
import { defineWindow, isObject } from "../registry";

export interface SourceClient {
  retain(): () => void;
  request<M extends keyof GitResults>(method: M, params: MethodParameters<M>): Promise<GitResults[M]>;
  onHandleChanged(method: "git.changed", handle: string, listener: () => void): () => void;
  listen(listener: () => void): () => void;
  getConnection(): { phase: string; error?: string };
}
export type SourceState = {
  hostId?: string;
  title: string; target: SourceTarget; requestedRefs?: { ref?: string; from?: string; to?: string };
  path?: string; sidebarOpen: boolean; sidebarWidth?: number;
};
const Viewer = lazy(() => import("./SourceViewer"));

export function createSourceWindow(hosts: HostRegistry) {
  const definition = defineWindow<SourceState>({
    kind: "source", version: 1, title: "Source Viewer",
    getTitle: state => state.title,
    readState(value) {
      if (!isObject(value) || typeof value.title !== "string" || !value.title.trim() || typeof value.sidebarOpen !== "boolean") return;
      if (!readHostId(value.hostId)) return;
      if (value.sidebarWidth !== undefined && (typeof value.sidebarWidth !== "number" || !Number.isFinite(value.sidebarWidth) || value.sidebarWidth <= 0)) return;
      if (value.requestedRefs !== undefined && (!isObject(value.requestedRefs) ||
        !Object.values(value.requestedRefs).every(ref => typeof ref === "string" && ref.length > 0))) return;
      const target = sourceTarget.safeParse(value.target);
      if (!target.success || (value.path !== undefined && !sourcePath.safeParse(value.path).success)) return;
      return value as SourceState;
    },
    Component: props => {
      const hostId = props.savedState.hostId ?? LOCAL_HOST;
      return <Suspense fallback={null}>
        <Viewer {...props} client={hosts.client(hostId)} openFile={file => hosts.openSource(hostId, file)} />
      </Suspense>;
    },
  });
  return {
    kind: definition.kind, resolve: definition.resolve, read: definition.read,
    async create({ title, path, sidebarOpen = true, ...source }: SourceViewerLaunch, hostId: string = LOCAL_HOST) {
      // Pin named refs before saving the record, including when the tab opens in the background.
      const target = await hosts.client(hostId).request("git.resolve", source);
      const requestedRefs = {
        ...(source.ref && { ref: source.ref }),
        ...(typeof source.diff?.from === "object" && { from: source.diff.from.ref }),
        ...(typeof source.diff?.to === "object" && { to: source.diff.to.ref }),
      };
      return definition.create({ ...hostRef(hostId), title, target, requestedRefs, sidebarOpen, ...(path !== undefined && { path }) });
    },
  };
}

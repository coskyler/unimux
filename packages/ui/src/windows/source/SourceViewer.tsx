import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { SourceEndpoint } from "@unimux/daemon-protocol";
import { File, PanelLeft } from "lucide-react";
import { errorText } from "../../agentClient/client";
import { Button, IconButton } from "../../design/Button";
import type { WindowProps } from "../registry";
import type { SourceState, SourceClient } from "./window";
import { SourceDocument } from "./SourceDocument";
import { SourceSidebar } from "./SourceSidebar";
import { SourceTree } from "./SourceTree";
import { useSource, useSourceRead } from "./useSource";

const endpointLabels = { index: "Staged", workingTree: "Working tree", emptyTree: "Empty tree" };

function revisionLabel(pinned: string, requested?: string) {
  if (requested && (requested.length < 4 || !pinned.startsWith(requested.toLowerCase()))) return requested;
  return pinned.slice(0, 8);
}

function sourceLabel({ target, requestedRefs }: SourceState) {
  const endpoint = (side: SourceEndpoint, requested?: string) =>
    typeof side === "string" ? endpointLabels[side] : revisionLabel(side.ref, requested);
  if (target.diff) return `${endpoint(target.diff.from, requestedRefs?.from)} → ${endpoint(target.diff.to, requestedRefs?.to)}`;
  if (target.ref) return `Commit ${revisionLabel(target.ref, requestedRefs?.ref)}`;
  return "Working folder";
}

export default function SourceViewer({ savedState: state, setSavedState, isVisible, client }: WindowProps<SourceState> & { client: SourceClient }) {
  const { handle, revision, error } = useSource(client, state.target, isVisible);
  const [initialWidth, setInitialWidth] = useState<number>();
  const [presented, setPresented] = useState(false);
  const [paintedPath, setPaintedPath] = useState<string>();
  const comparison = !!state.target.diff;
  const list = useCallback(() => client.request("git.changes", { handle: handle! }), [client, handle]);
  const changes = useSourceRead(state.target, comparison && handle ? list : undefined, revision);
  const path = state.path ?? changes.value?.[0]?.path;
  const change = changes.value?.find(c => c.path === path);
  useEffect(() => {
    if (path && !state.path) setSavedState(previous => previous.path ? previous : { ...previous, path });
  }, [path, state.path, setSavedState]);
  const previousPath = change?.previousPath;
  const read = useCallback(() => client.request("git.file", { handle: handle!, path: path!, previousPath }), [client, handle, path, previousPath]);
  const content = useSourceRead(path, handle && path && (!comparison || change && !change.binary) ? read : undefined, revision);
  const file = content.value;
  const [actionError, setActionError] = useState("");
  useEffect(() => setActionError(""), [path, handle]);
  const external = (side?: "from" | "to") => {
    if (handle && path) void client.request("git.external", { handle, path: side === "from" ? previousPath ?? path : path, side }).catch(e => setActionError(errorText(e)));
  };
  const total = changes.value?.reduce((t, c) => ({ added: t.added + c.added, deleted: t.deleted + c.deleted }), { added: 0, deleted: 0 });
  const toggle = () => setSavedState(previous => ({ ...previous, sidebarOpen: !previous.sidebarOpen }));
  const failure = error ?? changes.error ?? content.error;
  const ready = !!handle && (!comparison || !!changes.value) && (!state.sidebarOpen || initialWidth !== undefined)
    && (!path || paintedPath === path || (comparison && (!change || change.binary)));
  useLayoutEffect(() => {
    if (ready) setPresented(true);
  }, [ready]);
  const preparing = !presented && !ready && !failure;
  return <section className="source-viewer" data-preparing={preparing || undefined} aria-label="Source Viewer">
    <header>
      <IconButton aria-label="Toggle file sidebar" aria-expanded={state.sidebarOpen} onClick={toggle}><PanelLeft size={15} /></IconButton>
      {changes.value && <span className="source-count" title="Files changed">
        <File size={12} aria-hidden="true" />
        {changes.value.length.toLocaleString()}<span className="sr-only"> {changes.value.length === 1 ? "file" : "files"} changed</span>
      </span>}
      {total && <span className="source-count">
        <span className="source-added">+{total.added.toLocaleString()}</span>
        <span className="source-deleted">−{total.deleted.toLocaleString()}</span>
      </span>}
      {file?.kind === "text" && <span className="source-count">{file.lines.toLocaleString()} {file.lines === 1 ? "line" : "lines"}</span>}
      <span className="source-target">{sourceLabel(state)}</span>
      {path && <span className="source-path" title={path} data-selectable><bdi>{path}</bdi></span>}
    </header>
    {preparing && <p className="source-loading" role="status">Loading…</p>}
    <div className="source-body">
      {state.sidebarOpen && <SourceSidebar width={state.sidebarWidth} initialWidth={initialWidth}
        onResize={sidebarWidth => setSavedState(previous => ({ ...previous, sidebarWidth }))}>
        {(!comparison || changes.value) && <SourceTree client={client} handle={handle} revision={revision}
          onInitialWidth={initialWidth === undefined ? setInitialWidth : undefined} changes={changes.value} selected={path} onSelect={path => setSavedState(previous => previous.path === path ? previous : { ...previous, path })} />}
      </SourceSidebar>}
      <main data-selectable="">
        {failure ? <p role="alert">{failure}</p>
          : comparison && !changes.value ? <p role="status">Loading…</p>
          : comparison && !changes.value?.length ? <p>No changes in this folder.</p>
          : !path ? <p>{state.sidebarOpen ? "Select a file." : <Button onClick={toggle}>Choose file</Button>}</p>
          : comparison && !change ? <p>This file is no longer in the comparison.</p>
          : <SourceDocument key={path} path={path} file={file} change={change} open={external} onReady={presented ? undefined : setPaintedPath} />}
        {actionError && <p role="alert">{actionError}</p>}
      </main>
    </div>
  </section>;
}

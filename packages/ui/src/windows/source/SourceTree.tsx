import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileTree, useFileTree } from "@pierre/trees/react";
import type { SourceChange } from "@unimux/daemon-protocol";
import type { SourceClient } from "./window";
import { useSourceRead } from "./useSource";
import { diffCounts, initialTreeWidth } from "./sourceTreeRows";
import rowStyles from "./sourceTreeRows.css?raw";
import associations from "./seti/associations.json";
import spriteSheet from "./seti/icons.svg?raw";

const icons = { ...associations, spriteSheet, set: "none" } as const;

function parents(path?: string) {
  const parts = path?.split("/") ?? [];
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function SourceTree({ client, handle, revision, changes, selected, onSelect, onInitialWidth }: {
  client: SourceClient; handle?: string; revision: number; changes?: SourceChange[];
  selected?: string; onSelect(path: string): void; onInitialWidth?(width: number): void;
}) {
  const [expanded, setExpanded] = useState(() => parents(selected));
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const changesByPath = useRef(new Map<string, SourceChange>());
  const { model } = useFileTree({
    paths: [], icons, density: "compact", initialExpansion: changes ? "open" : "closed",
    unsafeCSS: rowStyles,
    labels: { containsGitStatusTitle: "", gitStatusTitles: { added: "", deleted: "", ignored: "", modified: "", renamed: "", untracked: "" } },
    renderRowDecoration: ({ item }) => {
      if (item.kind !== "file") return null;
      const parts = diffCounts(changesByPath.current.get(item.path));
      if (!parts.length) return null;
      const text = parts.map(part => part.text).join(" ");
      return { text, parts };
    },
    onSelectionChange: paths => {
      const path = paths.at(-1);
      if (path && !path.endsWith("/")) selectRef.current(path);
    },
  });
  const list = useCallback(async () => {
    const folders = new Set(expanded);
    async function children(parent?: string): Promise<string[]> {
      const entries = await client.request("git.directory", { handle: handle!, path: parent });
      const descendants = await Promise.all(entries.filter(e => e.directory && folders.has(e.path)).map(e => children(e.path)));
      return entries.map(entry => entry.path + (entry.directory ? "/" : "")).concat(...descendants);
    }
    return children();
  }, [client, expanded, handle]);
  const listing = useSourceRead("directory", handle && !changes ? list : undefined, revision);
  const paths = useMemo(() => changes?.map(entry => entry.path) ?? listing.value, [changes, listing.value]);
  const lastPaths = useRef<readonly string[]>([]);
  const expansion = useRef(expanded);
  expansion.current = expanded;
  useLayoutEffect(() => {
    if (!paths) return;
    if (paths.length !== lastPaths.current.length || paths.some((p, i) => p !== lastPaths.current[i])) {
      lastPaths.current = paths;
      model.resetPaths(paths, changes ? undefined : { initialExpandedPaths: expansion.current.map(p => p + "/") });
    }
    if (selected && !model.getItem(selected)?.isSelected()) model.getItem(selected)?.select();
  }, [model, paths, selected, changes]);
  useLayoutEffect(() => {
    if (!changes) return;
    changesByPath.current = new Map(changes.map(change => [change.path, change]));
    model.setGitStatus(changes.map(({ path, status }) => ({ path, status: status === "conflicted" ? "modified" : status })));
    // Counts can change without a Git status change to trigger a tree repaint.
    if (model.getFileTreeContainer()) model.render({});
  }, [model, changes]);
  useLayoutEffect(() => {
    if (!onInitialWidth || (!paths && !listing.error)) return;
    const rows = model.getVisibleRows(0, model.getVisibleCount() - 1);
    onInitialWidth(initialTreeWidth(rows, changesByPath.current));
  }, [model, paths, listing.error, onInitialWidth]);
  useEffect(() => {
    if (changes || !paths) return;
    const dirs = paths.filter(p => p.endsWith("/"));
    const sync = () => {
      const open = dirs.filter(path => {
        const item = model.getItem(path);
        return item && "isExpanded" in item && item.isExpanded();
      }).map(path => path.slice(0, -1));
      if (open.length !== expansion.current.length || open.some(p => !expansion.current.includes(p))) {
        expansion.current = open;
        setExpanded(open);
      }
    };
    return model.subscribe(sync);
  }, [model, changes, paths]);
  return <>
    {listing.error && <p role="alert">{listing.error}</p>}
    {paths?.length === 0 && !changes && <p>Empty folder</p>}
    <FileTree model={model} aria-label="Files" className="source-tree" />
  </>;
}

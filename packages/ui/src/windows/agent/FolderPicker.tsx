import type { DirectoryListing } from "@unimux/daemon-protocol";
import { Check, CornerLeftUp, Folder, House } from "lucide-react";
import { useEffect, useState } from "react";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { PopupList, type PopupItem } from "../../design/PopupList";
import { PopupSurface, type PopupAnchor } from "../../design/PopupMenu";
import { Tooltip } from "../../design/Tooltip";

type Page = Partial<DirectoryListing> & { error?: string };
type Target = Pick<Page, "path" | "parent">;

export function FolderPicker({ anchor, current, onSelect, onClose }: {
  anchor: PopupAnchor;
  current: string;
  onSelect(path: string): void;
  onClose(): void;
}) {
  const client = useAgentClient();
  const [request, setRequest] = useState<Target | undefined>({ path: current });
  const [page, setPage] = useState<Page>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    // Only delay the loading message. The same surface stays anchored for every page.
    const slow = setTimeout(() => setPage({ path: request.path }), 200);
    function finish(result: Page) {
      if (!active) return;
      clearTimeout(slow);
      setPage(result);
      setRequest(undefined);
    }
    void client.request("directory.list", { path: request.path }).then(finish,
      failure => finish({ ...request, error: errorText(failure) }));
    return () => { active = false; clearTimeout(slow); };
  }, [client, request]);

  const { path, parent, directories, error } = page ?? {};
  const location = path === null ? "Drives" : path ?? "Home";
  function navigate(path?: string | null, parent?: string | null) {
    if (!request) setRequest({ path, parent });
  }
  function pick(id: string) {
    if (request) return;
    if (id === "..") navigate(parent);
    else onSelect(id);
  }
  const items: PopupItem[] = directories?.map(dir => ({
    id: dir.path, name: dir.name, leading: <Folder size={14} />, open: () => navigate(dir.path, path),
  })) ?? [];
  if (parent !== undefined) items.unshift({ id: "..", name: "..", leading: <CornerLeftUp size={14} /> });
  if (directories && path) items.unshift({ id: path, name: "Select folder", leading: <Check size={14} /> });
  return <PopupSurface anchor={anchor} label="Choose folder" className="choice-picker agent-folder-popup" onClose={onClose}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Tab" && request) return onClose();
      if (event.key !== "ArrowLeft" || parent === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      navigate(parent);
    }}>
    {page && <>
      <Button className="choice-back" variant="ghost" aria-label="Home" onClick={() => navigate()}>
        <House size={14} aria-hidden="true" />
        <Tooltip content={location}><span className="popup-row-label" dir="rtl"><bdi>{location}</bdi></span></Tooltip>
      </Button>
      {error ? <div className="choice-group" role="alert">{error}</div> :
        !directories && <div className="choice-group" role="status">Loading folders…</div>}
      {(directories || items.length > 0) && <PopupList key={path} title="Choose folder" items={items}
        empty="No matching folders" pageSize={100} onPick={pick}/>}
    </>}
  </PopupSurface>;
}

import type { DirectoryListing } from "@unimux/daemon-protocol";
import { Check, CornerLeftUp, Folder, House } from "lucide-react";
import { useEffect, useState } from "react";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { ChoicePicker, type Choice } from "../../design/ChoicePicker";
import type { PopupAnchor } from "../../design/PopupMenu";
import { Tooltip } from "../../design/Tooltip";

type Target = Pick<Partial<DirectoryListing>, "path" | "parent">;
type Page = Partial<DirectoryListing> & { error?: string };

export function FolderPicker({ anchor, current, onSelect, onClose }: {
  anchor: PopupAnchor;
  current: string;
  onSelect(path: string): void;
  onClose(): void;
}) {
  const client = useAgentClient();
  const [request, setRequest] = useState<Target | undefined>({ path: current });
  const [page, setPage] = useState<Page>();
  function navigate(path?: string | null, parent?: string | null) {
    if (!request) setRequest({ path, parent });
  }
  useEffect(() => {
    if (!request) return;
    let active = true;
    // Keep the last complete page in place during a quick directory change.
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
  const up = parent === undefined ? undefined : () => navigate(parent);
  function pick(id: string) {
    if (request) return;
    if (id === "..") up?.();
    else onSelect(id);
  }
  const items: Choice[] = directories?.map(dir => ({
    id: dir.path, name: dir.name, leading: <Folder size={14} />, open: () => navigate(dir.path, path),
  })) ?? [];
  if (up) items.unshift({ id: "..", name: "..", leading: <CornerLeftUp size={14} /> });
  if (directories && path) items.unshift({ id: path, name: "Select folder", leading: <Check size={14} /> });
  return <ChoicePicker key={path} title="Choose folder" anchor={anchor} choices={items} onClose={onClose} deferred={!page}
    back={{ label: "Home", icon: <House size={14} aria-hidden="true" />, run: () => navigate(),
      current: <Tooltip content={location}><span className="popup-row-label" dir="rtl"><bdi>{location}</bdi></span></Tooltip> }}
    status={error ? <div className="choice-group" role="alert">{error}</div> :
      !directories ? <div className="choice-group" role="status">Loading folders…</div> : undefined}
    empty="No matching folders"
    onParent={up} onPick={pick} />;
}

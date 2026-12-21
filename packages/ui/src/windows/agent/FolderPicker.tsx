import type { DirectoryListing } from "@unimux/daemon-protocol";
import { Check, CornerLeftUp, Folder, House } from "lucide-react";
import { useEffect, useState } from "react";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { ChoicePicker } from "../../design/ChoicePicker";
import type { PopupAnchor } from "../../design/PopupMenu";
import { Tooltip } from "../../design/Tooltip";

export function FolderPicker({ anchor, current, onSelect, onClose }: {
  anchor: PopupAnchor;
  current: string;
  onSelect(path: string): void;
  onClose(): void;
}) {
  const client = useAgentClient();
  const [request, setRequest] = useState<{ path?: string | null }>({ path: current });
  const [listing, setListing] = useState<DirectoryListing>();
  const [error, setError] = useState<string>();
  function navigate(path?: string | null) {
    setError(undefined);
    setListing(undefined);
    setRequest({ path });
  }
  useEffect(() => {
    let active = true;
    void client.request("directory.list", request).then(value => {
      if (active) setListing(value);
    }, failure => {
      if (active) setError(errorText(failure));
    });
    return () => { active = false; };
  }, [client, request]);

  const path = listing ? listing.path : request.path;
  const location = path === null ? "Drives" : path ?? "Home";
  const items = listing?.directories.map(({ name, path }) => ({ id: path, name, leading: <Folder size={14} /> })) ?? [];
  if (listing?.parent !== undefined) items.unshift({ id: "..", name: "..", leading: <CornerLeftUp size={14} /> });
  if (listing?.path) items.unshift({ id: ".", name: "Select folder", leading: <Check size={14} /> });
  return <ChoicePicker title="Choose folder" anchor={anchor} choices={items} onClose={onClose}
    back={{ label: "Home", icon: <House size={14} aria-hidden="true" />, run: () => navigate(),
      current: <Tooltip content={location}><span className="popup-row-label" dir="rtl"><bdi>{location}</bdi></span></Tooltip> }}
    status={error ? <div className="choice-group" role="alert">{error}</div> :
      !listing ? <div className="choice-group" role="status">Loading folders…</div> : undefined}
    empty="No matching folders"
    onPick={id => {
      if (id === "." && listing?.path) onSelect(listing.path);
      else navigate(id === ".." ? listing?.parent : id);
    }} />;
}

import type { DirectoryListing } from "@unimux/daemon-protocol";
import { CornerLeftUp, Folder } from "lucide-react";
import { useEffect, useState } from "react";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { Dialog } from "../../design/Dialog";
import { PopupList } from "../../design/PopupList";

export function FolderDialog({ current, onSelect, onDismiss }: {
  current: string;
  onSelect(path: string): void;
  onDismiss(): void;
}) {
  const client = useAgentClient();
  const [request, navigate] = useState<{ path?: string | null }>({ path: current });
  const [listing, setListing] = useState<DirectoryListing>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    setError(undefined);
    setListing(undefined);
    void client.request("directory.list", request).then(value => {
      if (active) setListing(value);
    }, failure => {
      if (active) setError(errorText(failure));
    });
    return () => { active = false; };
  }, [client, request]);

  const path = listing ? listing.path : request.path;
  const items = listing?.directories.map(({ name, path }) => ({ id: path, name, leading: <Folder size={14} /> })) ?? [];
  if (listing?.parent !== undefined) items.unshift({ id: "..", name: "..", leading: <CornerLeftUp size={14} /> });
  return <Dialog title="Choose folder" description={path === null ? "Drives" : path}
    onDismiss={onDismiss}
    leadingAction={<Button variant="ghost" onClick={() => navigate({})}>Home</Button>}
    actions={<>
      <Button onClick={onDismiss}>Cancel</Button>
      <Button variant="primary" disabled={!listing?.path} onClick={() => listing?.path && onSelect(listing.path)}>Select folder</Button>
    </>}>
    <div className="agent-folders scroll-y scroll-isolated">
      {error ? <div role="alert">{error}</div> :
        !listing ? <div role="status">Loading folders…</div> :
        <PopupList title="Folders" showSearch items={items} empty="No matching folders"
          onPick={id => navigate({ path: id === ".." ? listing.parent : id })} />}
    </div>
  </Dialog>;
}

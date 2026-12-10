import type { WorkspaceStore } from "../workspaces";
import type { WindowAttention } from "../windows/attention";
import type { WindowRecord, WindowRegistry } from "../windows/registry";
import type { WorkspaceWorkingAgents } from "./workingAgents";

export function bindWorkspaceObservers(attention: WindowAttention, store: WorkspaceStore, registry: WindowRegistry, desktop: boolean, working?: WorkspaceWorkingAgents) {
  let previousList: ReturnType<WorkspaceStore["getShell"]>["workspaces"] | undefined;
  const sync = () => {
    if (store.isStaged()) return;
    const { activeId, workspaces } = store.getShell();
    const boards = new Map<string, Record<string, WindowRecord>>();
    const membership = previousList !== workspaces ? new Map<string, string>() : undefined;
    for (const workspace of workspaces) {
      if (membership) for (const id of workspace.tabIds ?? []) membership.set(id, workspace.id);
      const records = desktop && workspace.id !== activeId ? workspace.observedWindows : store.getBoard(workspace.id).windows;
      if (records) boards.set(workspace.id, records);
    }
    if (membership) attention.setMembership(membership);
    previousList = workspaces;
    attention.retainWorkspaces(new Set(boards.keys()));
    for (const [id, records] of boards) attention.reconcile(id, records, registry);
    working?.reconcile(boards, workspaces);
  };
  attention.start();
  sync();
  const unsubscribe = store.subscribe(sync);
  return () => { unsubscribe(); attention.dispose(); working?.dispose(); };
}

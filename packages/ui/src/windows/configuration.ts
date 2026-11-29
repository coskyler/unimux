import type { WindowRecord, WindowRegistry } from "./registry";

export type WindowDirection = "within" | "right" | "below";

export interface WindowPlacement {
  groupId?: string;
  direction?: WindowDirection;
}

export type OpenWindow = (record: WindowRecord, placement?: WindowPlacement) => string | undefined;

interface InitialWindow {
  record: WindowRecord;
  relativeTo?: number;
  direction?: WindowDirection;
  active?: boolean;
}

export interface WindowConfiguration {
  registry: WindowRegistry;
  newWindow(titles: readonly (string | undefined)[]): WindowRecord;
  initialWindows(workspaceId: string): readonly InitialWindow[];
}

import type { WindowLaunch } from "@unimux/daemon-protocol";
import type { WindowRecord, WindowRegistry } from "./registry";

export type WindowDirection = "within" | "right" | "below";

export interface WindowPlacement {
  groupId?: string;
  inactive?: boolean;
  direction?: WindowDirection;
}

export type OpenWindow = (record: WindowRecord, placement?: WindowPlacement) => string | undefined;

export interface WindowConfiguration {
  registry: WindowRegistry;
  newWindow(source?: WindowRecord): WindowRecord | Promise<WindowRecord>;
  createForLaunch?(launch: WindowLaunch, hostId: string): Promise<WindowRecord>;
}

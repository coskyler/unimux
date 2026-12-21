import type { WindowAttentionSource } from "./attention";
import { createElement, type ComponentType, type ReactNode } from "react";

const textEncoder = new TextEncoder();

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface WindowRecord {
  kind: string;
  version: number;
  state: JsonValue;
}

interface WindowView {
  windowId: string;
  runTask(work: (checkpoint: () => Promise<void>) => Promise<void>): Promise<void>;
  isVisible: boolean;
  isActive: boolean;
}

type StateUpdate<State> = (previous: State) => State;

export interface WindowProps<State> extends WindowView {
  savedState: State;
  setSavedState(update: StateUpdate<State>): boolean;
}

export interface WindowSession { hostId: string; id: string }

interface WindowDefinition<State extends JsonValue> {
  kind: string;
  version: number;
  title: string;
  maxStateKiB?: number | null;
  keepMounted?: boolean;
  Component: ComponentType<WindowProps<State>>;
  readState(value: JsonValue): State | undefined;
  getTitle?(state: State): string | undefined;
  subscribeTitle?(state: State, change: () => void): () => void;
  session?(state: State): WindowSession | undefined;
  attention?(state: State): WindowAttentionSource | undefined;
}

interface ResolvedWindow {
  subscribeTitle?(change: () => void): () => void;
  keepMounted?: boolean;
  session?: WindowSession;
  title: string;
  attention?: WindowAttentionSource;
  render(view: WindowView, save: (update: StateUpdate<JsonValue>) => boolean): ReactNode;
}

interface WindowKind {
  kind: string;
  resolve(record: WindowRecord): ResolvedWindow | undefined;
}

export function defineWindow<State extends JsonValue>(definition: WindowDefinition<State>) {
  const { kind, version, title, Component, readState, getTitle, attention, maxStateKiB = 64 } = definition;

  function validate(state: State) {
    if (!isJsonValue(state) || readState(state) === undefined) {
      throw new WindowStateError("Unable to save this tab. Its state is invalid.");
    }
    if (maxStateKiB !== null && textEncoder.encode(JSON.stringify(state)).byteLength > maxStateKiB * 1024) {
      throw new WindowStateError(`Unable to save this tab. Its state exceeds ${maxStateKiB} KiB.`);
    }
    return state;
  }

  function read(record?: WindowRecord) {
    if (record?.kind === kind && record.version === version) return readState(record.state);
  }

  return {
    kind, read,
    create(state: State): WindowRecord {
      return { kind, version, state: validate(state) };
    },
    resolve(record: WindowRecord): ResolvedWindow | undefined {
      const state = read(record);
      if (state === undefined) return;
      const subscribe = definition.subscribeTitle;
      return {
        get title() { return getTitle?.(state) ?? title; },
        subscribeTitle: subscribe && (change => subscribe(state, change)),
        keepMounted: definition.keepMounted,
        session: definition.session?.(state),
        attention: attention?.(state),
        render(view, save) {
          return createElement(Component, {
            ...view,
            savedState: state,
            setSavedState: (update) => save((value) => {
              const previous = readState(value);
              if (previous === undefined) throw new WindowStateError("The saved tab state is invalid.");
              return validate(update(previous));
            }),
          });
        },
      };
    },
  };
}

export function createWindowRegistry(...kinds: WindowKind[]) {
  const registry = new Map<string, WindowKind>();
  for (const kind of kinds) {
    if (registry.has(kind.kind)) throw new Error(`Duplicate window kind: ${kind.kind}`);
    registry.set(kind.kind, kind);
  }
  return {
    resolve(record: WindowRecord | undefined) {
      if (!record) return;
      try {
        return registry.get(record.kind)?.resolve(record);
      } catch {
        return undefined;
      }
    },
  };
}

export type WindowRegistry = ReturnType<typeof createWindowRegistry>;

export class WindowStateError extends Error {}

export function isWindowRecord(value: unknown): value is WindowRecord {
  return isObject(value) && typeof value.kind === "string" && Number.isSafeInteger(value.version) && isJsonValue(value.state);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return true;
  if (typeof value !== "object" || seen.has(value)) return false;
  const entries: Iterable<unknown> = Array.isArray(value) ? value : Object.values(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  seen.add(value);
  for (const entry of entries) {
    if (!isJsonValue(entry, seen)) return false;
  }
  seen.delete(value);
  return true;
}

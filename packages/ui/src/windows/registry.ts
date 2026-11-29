import { createElement, type ComponentType, type ReactNode } from "react";

const MAX_STATE_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface WindowRecord {
  kind: string;
  version: number;
  state: JsonValue;
}

interface WindowView {
  windowId: string;
  isVisible: boolean;
  isActive: boolean;
}

type StateUpdate<State> = (previous: State) => State;

export interface WindowProps<State> extends WindowView {
  savedState: State;
  setSavedState(update: StateUpdate<State>): void;
}

interface WindowDefinition<State extends JsonValue> {
  kind: string;
  version: number;
  title: string;
  Component: ComponentType<WindowProps<State>>;
  readState(value: JsonValue): State | undefined;
  getTitle?(state: State): string;
}

interface ResolvedWindow {
  title: string;
  render(view: WindowView, save: (update: StateUpdate<JsonValue>) => void): ReactNode;
}

interface WindowKind {
  kind: string;
  resolve(record: WindowRecord): ResolvedWindow | undefined;
}

export function defineWindow<State extends JsonValue>(definition: WindowDefinition<State>) {
  const { kind, version, title, Component, readState, getTitle } = definition;

  function validate(state: State) {
    if (!isJsonValue(state) || readState(state) === undefined) {
      throw new WindowStateError("Unable to save this tab. Its state is invalid.");
    }
    if (textEncoder.encode(JSON.stringify(state)).byteLength > MAX_STATE_BYTES) {
      throw new WindowStateError("Unable to save this tab. Its state exceeds 64 KiB.");
    }
    return state;
  }

  return {
    kind,
    create(state: State): WindowRecord {
      return { kind, version, state: validate(state) };
    },
    resolve(record: WindowRecord): ResolvedWindow | undefined {
      if (record.version !== version) return;
      const state = readState(record.state);
      if (state === undefined) return;
      const label = getTitle?.(state);
      return {
        title: typeof label === "string" ? label : title,
        render(view, save) {
          return createElement(Component, {
            ...view,
            savedState: state,
            setSavedState: (update) => save((value) => {
              const previous = readState(value);
              return previous === undefined ? value : validate(update(previous));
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

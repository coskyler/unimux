import { createContext } from "react";
import type { ConversationItem } from "@unimux/daemon-protocol";

type LayoutSize = { width: number; height: number };
type ItemLayoutSizes = { images: Map<string, LayoutSize>; widgets: Map<number, LayoutSize> };
export const ItemLayoutSizesContext = createContext<ItemLayoutSizes | undefined>(undefined);

// The canonical item outlives its mounted row, but can be collected when its history page is evicted.
export function createTranscriptLayoutSizes() {
  const items = new WeakMap<ConversationItem, ItemLayoutSizes>();
  return (item: ConversationItem) => {
    let sizes = items.get(item);
    if (!sizes) {
      sizes = { images: new Map(), widgets: new Map() };
      items.set(item, sizes);
    }
    return sizes;
  };
}

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import type { ConversationItem } from "@unimux/agent-protocol";

type ImageSize = { width: number; height: number };
type ItemImageSizes = Map<string, ImageSize>;
export const ItemImageSizesContext = createContext<ItemImageSizes | undefined>(undefined);

// The canonical item outlives its mounted row, but can be collected when its history page is evicted.
export function createTranscriptImageSizes() {
  const items = new WeakMap<ConversationItem, ItemImageSizes>();
  return (item: ConversationItem) => {
    let sizes = items.get(item);
    if (!sizes) {
      sizes = new Map();
      items.set(item, sizes);
    }
    return sizes;
  };
}

export function TranscriptImage({ imageKey, url, alt, placeholder, caption, onError, referrerPolicy }: {
  imageKey: string;
  url?: string;
  alt: string;
  placeholder?: ReactNode;
  caption?: boolean;
  onError?(): void;
  referrerPolicy?: "no-referrer";
}) {
  const sizes = useContext(ItemImageSizesContext);
  const [loaded, setLoaded] = useState<string>();
  const remember = useCallback((image: HTMLImageElement | null) => {
    if (!url || !image?.complete || !image.naturalWidth || !image.naturalHeight) return;
    sizes?.set(imageKey, { width: image.naturalWidth, height: image.naturalHeight });
    setLoaded(url);
  }, [sizes, imageKey, url]);
  const size = sizes?.get(imageKey);
  if (!url && !size) return placeholder;

  // Use a replaced element even while the local URL is pending. Its intrinsic sizing
  // participates in automatic table layout the same way as the decoded image.
  const reserve = size && (!url || loaded !== url);
  const style = reserve ? {
    width: `min(${size.width}px, calc(var(--agent-preview-max-height) * ${size.width / size.height}))`,
    height: "auto",
    aspectRatio: `auto ${size.width} / ${size.height}`,
  } : undefined;
  return <>
    <span className="agent-transcript-image">
      <img ref={remember} src={url} alt={url ? alt : ""} style={style} referrerPolicy={referrerPolicy}
        loading="lazy" decoding="async" onLoad={event => remember(event.currentTarget)} onError={url ? onError : undefined}/>
      {!url && placeholder && <span className="agent-image-pending">{placeholder}</span>}
    </span>
    {caption && <span className="agent-media-caption">{alt}</span>}
  </>;
}

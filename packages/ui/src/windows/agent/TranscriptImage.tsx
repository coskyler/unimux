import { embeddedMedia, useMediaTrigger } from "./messageMedia";
import { useCallback, useContext, useState, type ComponentProps, type ReactNode } from "react";
import { ItemLayoutSizesContext } from "./transcriptLayout";

export type ImageDimensions = Pick<ComponentProps<"img">, "width" | "height" | "title">;
export function TranscriptImage({ imageKey, url, blob, alt, placeholder, caption, onError, referrerPolicy, dimensions }: {
  dimensions?: ImageDimensions;
  imageKey: string;
  url?: string;
  blob?: Blob;
  alt: string;
  placeholder?: ReactNode;
  caption?: boolean;
  onError?(): void;
  referrerPolicy?: "no-referrer";
}) {
  const trigger = useMediaTrigger(alt);
  const sizes = useContext(ItemLayoutSizesContext)?.images;
  const [loaded, setLoaded] = useState<string>();
  const remember = useCallback((image: HTMLImageElement | null) => {
    if (image && blob) embeddedMedia.set(image, [{ kind: "image", source: blob, label: alt }]);
    if (!url || !image?.complete || !image.naturalWidth || !image.naturalHeight) return;
    sizes?.set(imageKey, { width: image.naturalWidth, height: image.naturalHeight });
    setLoaded(url);
  }, [sizes, imageKey, url, blob, alt]);
  const size = sizes?.get(imageKey);
  const sized = !!size || !!(dimensions?.width && dimensions.height);
  if (!url && !sized) return placeholder;

  // Keep the placeholder in flow until the image can supply its own size.
  // An unresolved or broken native image has different layout from either state.
  const pending = !!url && loaded !== url && !sized;
  const hold = pending && placeholder != null;

  // Use a replaced element even while the local URL is pending. Its intrinsic sizing
  // participates in automatic table layout the same way as the decoded image.
  const reserve = size && (!url || loaded !== url);
  const style = reserve ? {
    width: dimensions?.width ?? (dimensions?.height ? "auto" : `min(${size.width}px, calc(var(--agent-preview-max-height) * ${size.width / size.height}))`),
    height: dimensions?.height ?? "auto",
    aspectRatio: `auto ${size.width} / ${size.height}`,
  } : hold ? { display: "none" } : undefined;
  return <>
    <span className="agent-transcript-image" data-layout-pending={pending || undefined}>
      <img {...dimensions} {...(url && trigger)} ref={remember} src={url} alt={url ? alt : ""} style={style} referrerPolicy={referrerPolicy}
        decoding="async" onLoad={event => remember(event.currentTarget)} onError={url ? onError : undefined}/>
      {hold && placeholder}
      {!url && placeholder && <span className="agent-image-pending">{placeholder}</span>}
    </span>
    {caption && !hold && <span className="agent-media-caption">{alt}</span>}
  </>;
}

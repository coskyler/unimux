import { useCallback, useContext, type KeyboardEvent, type MouseEvent } from "react";
import { OpenMedia, type MediaItem } from "../../media/MediaViewer";

// Read the mounted message in document order only on activation. Keep DOM nodes
// out of the snapshot so the transcript can recycle the row while it's open.
export const embeddedMedia = new WeakMap<HTMLElement, readonly MediaItem[]>();
const scope = "[data-chat-row], .agent-attachments";
export function useOpenMessageMedia() {
  const open = useContext(OpenMedia);
  return useCallback((target: HTMLElement, position = 0) => {
    const root = target.closest(scope);
    const items: MediaItem[] = [];
    let index = -1;
    for (const node of root?.querySelectorAll<HTMLElement>("[data-media]") ?? [target]) {
      if (node.closest(scope) !== root) continue;
      const embedded = embeddedMedia.get(node);
      if (embedded) {
        if (node === target && embedded[position]) index = items.length + position;
        for (const item of embedded) items.push(item);
        continue;
      }
      const media = node instanceof HTMLImageElement || node instanceof HTMLVideoElement ? node : node.querySelector("img,video");
      if (!(media instanceof HTMLImageElement || media instanceof HTMLVideoElement)) continue;
      const source = media.currentSrc || media.src;
      if (!source) continue;
      const video = media instanceof HTMLVideoElement;
      if (node === target) {
        index = items.length;
        if (video) media.pause();
      }
      items.push({ kind: video ? "video" : "image", source, label: node.dataset.media!, time: video ? media.currentTime : undefined });
    }
    if (index >= 0) open({ items, index });
  }, [open]);
}

// Keep the dialog's focus return target on the previously focused control.
export function preserveMediaTriggerFocus(event: MouseEvent<HTMLElement>) {
  if (event.button === 0) event.preventDefault();
}

export function useMediaTrigger(label: string) {
  const open = useOpenMessageMedia();
  function activate(event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) {
    event.preventDefault();
    event.stopPropagation();
    open(event.currentTarget);
  }
  return {
    "data-media": label, tabIndex: 0, onClick: activate,
    onMouseDown: preserveMediaTriggerFocus,
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key === "Enter" || event.key === " ") activate(event);
    },
  };
}

// Embedded in the sandbox before the widget runs. Keep this function self-contained.
export function installWidgetMedia(send: (data: unknown) => void, preview: boolean) {
  type Media = HTMLImageElement | HTMLVideoElement;
  const blobs = new Map<string, Promise<Blob | undefined>>();
  const off = '[data-unimux-viewer="off"]';
  let disposed = false;
  let pending = 0;
  let revision = 0;
  let previous: { element: Media; url: string; label: string }[] = [];
  let positions = "[]";
  const sizes = new ResizeObserver(placeButtons);
  function schedule() {
    if (!pending && !disposed) pending = requestAnimationFrame(() => { pending = 0; scan(); });
  }

  function placeButtons() {
    const buttons = previous.flatMap(({ element }, index) => {
      if (!(element instanceof HTMLVideoElement)) return [];
      const { top, right, width, height } = element.getBoundingClientRect();
      if (!width || !height || getComputedStyle(element).visibility !== "visible") return [];
      return [{ index, top, right: innerWidth - right }];
    });
    const key = JSON.stringify(buttons);
    if (key !== positions) {
      positions = key;
      send({ type: "videoPositions", buttons });
    }
  }

  async function scan(target?: Media) {
    const entries = Array.from(document.querySelectorAll<Media>("img, video")).flatMap(element => {
      if (element.closest(off)) return [];
      const url = element.currentSrc || element.src ||
        (element instanceof HTMLVideoElement && element.querySelector<HTMLSourceElement>("source[src]")?.src);
      if (!url) return [];
      const label = element.getAttribute("alt") || element.getAttribute("aria-label") || element.title ||
        (element instanceof HTMLVideoElement ? "Video" : "Image");
      return [{ element, url, label }];
    });
    const index = target ? entries.findIndex(entry => entry.element === target) : -1;
    const changed = previous.length !== entries.length || entries.some(({element, url, label}, i) =>
      previous[i]?.element !== element || previous[i]?.url !== url || previous[i]?.label !== label);
    if (changed) {
      previous = entries;
      sizes.disconnect();
      for (const { element } of entries) {
        if (!(element instanceof HTMLVideoElement)) continue;
        sizes.observe(element);
        if (document.body) sizes.observe(document.body);
      }
      const active = new Set(entries.map(entry => entry.url));
      for (const url of blobs.keys()) if (!active.has(url)) blobs.delete(url);
    }
    placeButtons();
    if (!changed && index < 0) return;
    const version = ++revision;
    const items = await Promise.all(entries.map(async ({ element, url, label }) => {
      const video = element instanceof HTMLVideoElement;
      const time = video ? element.currentTime : undefined;
      // Blob URLs belong to the opaque document. Send the Blob itself across the port.
      if (url.startsWith("blob:") && !blobs.has(url))
        blobs.set(url, fetch(url).then(response => response.blob()).catch(() => undefined));
      const source = blobs.has(url) ? await blobs.get(url) : url;
      return { kind: video ? "video" : "image", label, source, time };
    }));
    if (!disposed && (version === revision || index >= 0)) send({ type: "media", items, index });
  }

  window.addEventListener("click", event => {
    if (!event.isTrusted || event.button !== 0) return;
    let image = event.target;
    const root = document.documentElement;
    if (preview && root.inert) {
      // Streaming previews retarget the click to the document. Hit-test synchronously
      // without dispatching any input to the unfinished widget.
      root.inert = false;
      try { image = document.elementFromPoint(event.clientX, event.clientY); }
      finally { root.inert = true; }
    }
    if (!(image instanceof HTMLImageElement) ||
        image.closest(off) || !(image.currentSrc || image.src)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void scan(image);
  }, true);
  window.addEventListener("scroll", placeButtons, true);
  window.addEventListener("resize", schedule);
  for (const type of ["load", "loadedmetadata", "emptied"]) document.addEventListener(type, event => {
    if (event.target instanceof HTMLImageElement || event.target instanceof HTMLVideoElement) schedule();
  }, true);
  function containsMedia(node: Node) {
    return node instanceof Element && (node.matches("img, video, source") || !!node.querySelector("img, video, source"));
  }
  const mutations = new MutationObserver(records => {
    if (records.some(record => record.type === "attributes" || Array.from(record.addedNodes).some(containsMedia) ||
        Array.from(record.removedNodes).some(containsMedia))) schedule();
  });
  mutations.observe(document, { subtree: true, childList: true, attributes: true,
    attributeFilter: ["src", "srcset", "sizes", "alt", "title", "aria-label", "data-unimux-viewer"] });
  schedule();
  return {
    expand(index: number) {
      const video = previous[index]?.element;
      if (!(video instanceof HTMLVideoElement) || !video.isConnected || video.closest(off)) return;
      video.pause();
      void scan(video);
    },
    dispose() {
      disposed = true;
      if (previous.length) send({ type: "media", items: [], index: -1 });
      if (positions !== "[]") send({ type: "videoPositions", buttons: [] });
      cancelAnimationFrame(pending);
      mutations.disconnect();
      sizes.disconnect();
    },
  };
}

import { installWidgetMedia } from "./widget-media.js";
import { prepareVideoPreview } from "@unimux/daemon-protocol/browser/video-preview";

// A separate HTTP document lets the widget run scripts under its own CSP. The
// desktop shell keeps its normal script policy. This endpoint has no session state.
export const htmlPreviewPolicy = [
  "sandbox allow-scripts allow-forms", "default-src 'none'", "object-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https: http://127.0.0.1:* blob:",
  "style-src 'unsafe-inline' https: http://127.0.0.1:*",
  "img-src https: http://127.0.0.1:* data: blob:",
  "media-src https: http://127.0.0.1:* data: blob:",
  "font-src https: http://127.0.0.1:* data:",
  "connect-src 'self' https: wss: blob:", "frame-src 'self' https: blob: data:",
].join("; ");

const previewHead = `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'none'; frame-src 'none'; form-action 'none'">`;

export const htmlPreviewPage = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="dark"><script>
{
  const {port1: port, port2} = new MessageChannel();
  const previewVideo = ${prepareVideoPreview.toString()};
  const installMedia = ${installWidgetMedia.toString()};
  let stopLayout, style, media;
  function forwardText(event) {
    if (!event.isTrusted || event.defaultPrevented || document.designMode === 'on' ||
        event.composedPath().some(node => node instanceof Element && (node.isContentEditable ||
          node.matches('input, textarea, select, button, a[href], summary, video[controls], audio[controls], [role="button"], [role="textbox"], dialog, [role="dialog"], [role="menu"]')))) return;
    let text;
    if (event.type === 'keydown') {
      if (event.isComposing || event.metaKey || ((event.ctrlKey || event.altKey) && !event.getModifierState('AltGraph')) ||
          Array.from(event.key).length !== 1) return;
      text = event.key;
    } else {
      const data = event.clipboardData;
      if (!data || data.files.length) return;
      text = data.getData('text/plain');
    }
    // Clipboard data expires after dispatch. Check cancellation after widget handlers have run.
    if (text) setTimeout(() => {
      if (!event.defaultPrevented) port.postMessage({type: 'insertText', text});
    }, 0);
  }
  function openLink(event) {
    if (!event.isTrusted || event.defaultPrevented || event.button !== (event.type === 'auxclick' ? 1 : 0)) return;
    const link = event.composedPath().find(node => node instanceof Element && node.matches('a[href], area[href]'));
    if (!link || link.hasAttribute('download')) return;
    let href;
    try { href = new URL(link.getAttribute('href'), link.baseURI); } catch { return; }
    if (href.protocol !== 'https:' && href.protocol !== 'http:') return;
    if (href.href.split('#')[0] === location.href.split('#')[0]) return;
    // The sandbox blocks new windows. Leave cancellation to the widget's handlers
    // and inspect the result after dispatch, even if propagation stopped.
    const target = link.getAttribute('target');
    link.setAttribute('target', '_blank');
    setTimeout(() => {
      if (link.getAttribute('target') === '_blank') {
        if (target === null) link.removeAttribute('target');
        else link.setAttribute('target', target);
      }
      if (!event.defaultPrevented) port.postMessage({type: 'openLink', href: href.href});
    }, 0);
  }
  let theme;
  function applyTheme() {
    if (!document.head) return;
    if (!style?.isConnected) { style = document.createElement('style'); document.head.prepend(style); }
    style.textContent = ':where(html){color-scheme:' + theme.scheme + ';color:' + theme.color + ';font:' + theme.font + '} :where(body){margin:0;display:flow-root} :where(img:not([data-unimux-viewer=off], [data-unimux-viewer=off] *)){cursor:zoom-in}';
  }
  function layout() {
    if (!document.body) return;
    applyTheme();
    stopLayout?.();
    let last;
    const sizes = [];
    function reportSize() {
      const body = document.body, css = getComputedStyle(body);
      const height = Math.max(body.getBoundingClientRect().height, body.scrollHeight) + parseFloat(css.marginTop) + parseFloat(css.marginBottom);
      // Keep the host's reserved height while the document's initial resources load.
      const wanted = Math.ceil(document.readyState === 'complete' ? height : Math.max(innerHeight, height));
      if (last && last.width === innerWidth && last.frame === innerHeight && last.wanted === wanted) return;
      // Only follow changes caused by applying our own size. If the body's
      // height depends on the viewport and repeats, keep the larger extent.
      if (!last || last.width !== innerWidth || last.sent !== innerHeight || last.frame === innerHeight || wanted === innerHeight)
        sizes.length = 0;
      const repeat = sizes.indexOf(wanted);
      const sent = repeat < 0 ? wanted : Math.max(innerHeight, ...sizes.slice(repeat));
      last = { width: innerWidth, frame: innerHeight, wanted, sent };
      sizes.push(wanted);
      if (sizes.length > 16) sizes.shift();
      port.postMessage(sent);
    }
    reportSize();
    const observer = new ResizeObserver(reportSize);
    if (document.readyState !== 'complete') window.addEventListener('load', reportSize, {once:true});
    window.addEventListener('resize', reportSize);
    observer.observe(document.body);
    stopLayout = () => {
      observer.disconnect();
      window.removeEventListener('load', reportSize);
      window.removeEventListener('resize', reportSize);
    };
  }
  let previewHtml;
  port.onmessage = ({data}) => {
    if (data.type === 'expandVideo') { media?.expand(data.index); return; }
    theme = data.theme;
    if (data.type === 'theme') { applyTheme(); return; }
    const preview = !data.complete;
    if (preview && data.html === previewHtml) return;
    previewHtml = preview ? data.html : undefined;
    stopLayout?.();
    media?.dispose();
    document.open();
    media = installMedia(message => port.postMessage(message), preview);
    window.addEventListener('pointerdown', event => {
      if (event.isTrusted && event.button === 0) port.postMessage('primaryPress');
    }, true);
    window.addEventListener('keydown', forwardText, true);
    window.addEventListener('paste', forwardText, true);
    if (!preview) {
      window.addEventListener('click', openLink, true);
      window.addEventListener('auxclick', openLink, true);
    }
    document.addEventListener('loadedmetadata', event => {
      const video = event.target;
      if (video instanceof HTMLVideoElement) requestAnimationFrame(() => previewVideo(video));
    }, true);
    if (preview) document.write(${JSON.stringify(previewHead)});
    document.write(data.html);
    document.close();
    if (preview) document.documentElement.inert = true;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', layout, {once:true});
    layout();
  };
  parent.postMessage('unimux-html-preview', '*', [port2]);
}
</script><body></body>`;

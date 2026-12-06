// A separate HTTP document lets the widget run scripts under its own CSP. The
// desktop shell keeps its normal script policy. This endpoint has no session state.
export const htmlPreviewPolicy = [
  "sandbox allow-scripts allow-forms", "default-src 'none'", "object-src 'none'",
  "script-src 'unsafe-inline' https: http://127.0.0.1:* blob:",
  "style-src 'unsafe-inline' https: http://127.0.0.1:*",
  "img-src https: http://127.0.0.1:* data: blob:",
  "media-src https: http://127.0.0.1:* data: blob:",
  "font-src https: http://127.0.0.1:* data:",
  "connect-src 'self' https: wss:", "frame-src 'self' https: blob: data:",
].join("; ");

const previewHead = `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'none'; frame-src 'none'; form-action 'none'">`;

export const htmlPreviewPage = `<!doctype html><meta charset="utf-8"><script>
{
  const {port1: port, port2} = new MessageChannel();
  let observer, style;
  function layout(theme) {
    if (!document.body) return;
    if (!style?.isConnected) { style = document.createElement('style'); document.head.prepend(style); }
    style.textContent = ':where(html){color-scheme:' + theme.scheme + ';color:' + theme.color + ';font:' + theme.font + '} :where(body){margin:0;display:flow-root}';
    observer?.disconnect();
    observer = new ResizeObserver(() => {
      const body = document.body, css = getComputedStyle(body);
      const height = Math.max(body.getBoundingClientRect().height, body.scrollHeight);
      port.postMessage(height + parseFloat(css.marginTop) + parseFloat(css.marginBottom));
    });
    observer.observe(document.body);
  }
  let previewHtml;
  port.onmessage = ({data}) => {
    if (previewHtml !== undefined && data.complete) {
      // A document's CSP can only tighten. Reopen the shell in this same
      // iframe to activate its finished HTML while retaining the measured height.
      port.close();
      location.reload();
      return;
    }
    const preview = !data.complete;
    if (preview && data.html === previewHtml) return;
    previewHtml = preview ? data.html : undefined;
    observer?.disconnect();
    document.open();
    if (preview) document.write(${JSON.stringify(previewHead)});
    document.write(data.html);
    document.close();
    if (preview) document.documentElement.inert = true;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => layout(data.theme), {once:true});
    layout(data.theme);
  };
  parent.postMessage('unimux-html-preview', '*', [port2]);
}
</script><body></body>`;

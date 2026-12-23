import { useEffect, useMemo, useState } from "react";
import { File, PatchDiff, Virtualizer } from "@pierre/diffs/react";
import type { SourceChange, SourceFile } from "@unimux/daemon-protocol";
import { codeHighlightOptions } from "../../design/codeHighlightOptions";
import { Button } from "../../design/Button";

const baseOptions = { ...codeHighlightOptions, themeType: "dark", disableFileHeader: true, diffStyle: "unified", lineDiffType: "none" } as const;

type BinaryProps = {
  file: Extract<SourceFile, { kind: "image" | "binary" }>;
  onReady?: () => void;
  open(): void;
};

function ExternalFile({ file, onReady, open }: BinaryProps) {
  return <div className="source-details source-binary-file" ref={node => { if (node) onReady?.(); }}>
    <span>{file.mime} · {file.size.toLocaleString()} bytes</span>
    <Button variant="text" onClick={() => open()}>Open externally</Button>
  </div>;
}

function SourceImage({ file, path, onReady, open }: BinaryProps & { file: Extract<SourceFile, { kind: "image" }>; path: string }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
    const src = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file.data, file.mime]);
  if (!url) return null;
  if (failed === url) return <ExternalFile file={file} open={open} onReady={onReady} />;
  return <div className="source-image scroll-y"><img src={url} alt={path} onLoad={onReady} onError={() => setFailed(url)} /></div>;
}

export function SourceDocument({ path, change, file, open, onReady }: {
  path: string; change?: SourceChange; file?: SourceFile; onReady?(path: string): void; open(side?: "from" | "to"): void;
}) {
  const ready = useMemo(() => onReady && (() => onReady(path)), [onReady, path]);
  const options = useMemo(() => ready ? { ...baseOptions, onPostRender: (_node: HTMLElement, _file: unknown, phase: string) => {
    if (phase !== "unmount") ready();
  } } : baseOptions, [ready]);
  if (change?.binary) return <div className="source-details">
    <span>Binary file · {change.status}</span>
    {change.status !== "added" && <Button onClick={() => open("from")}>Open before</Button>}
    {change.status !== "deleted" && <Button onClick={() => open("to")}>Open after</Button>}
  </div>;
  if (!file) return null;
  if (file.kind === "image") return <SourceImage file={file} path={path} onReady={ready} open={open} />;
  if (file.kind === "binary") return <ExternalFile file={file} open={open} onReady={ready} />;
  return <Virtualizer className="source-code scroll-isolated">
    {file.kind === "text" ? <File file={{ name: path, contents: file.text }} options={options} />
      : file.patch.includes("\n@@ ") && !file.patch.includes("\ndiff --git ")
        ? <PatchDiff patch={file.patch} options={options} />
        : <pre ref={node => { if (node) ready?.(); }}>{file.patch || "No changes."}</pre>}
  </Virtualizer>;
}

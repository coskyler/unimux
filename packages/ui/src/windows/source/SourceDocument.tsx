import { useEffect, useState } from "react";
import { File, PatchDiff, Virtualizer } from "@pierre/diffs/react";
import type { SourceChange, SourceFile } from "@unimux/daemon-protocol";
import { codeHighlightOptions } from "../../design/codeHighlightOptions";
import { Button } from "../../design/Button";

const options = { ...codeHighlightOptions, themeType: "dark", disableFileHeader: true, diffStyle: "unified", lineDiffType: "none" } as const;

function SourceImage({ file, path }: { file: Extract<SourceFile, { kind: "image" }>; path: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
    const src = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return url && <img src={url} alt={path} />;
}

export function SourceDocument({ path, change, file, open }: {
  path: string; change?: SourceChange; file?: SourceFile; open(side?: "from" | "to"): void;
}) {
  if (change?.binary) return <div className="source-details">
    <span>Binary file · {change.status}</span>
    {change.status !== "added" && <Button onClick={() => open("from")}>Open before</Button>}
    {change.status !== "deleted" && <Button onClick={() => open("to")}>Open after</Button>}
  </div>;
  if (!file) return <p role="status">Loading…</p>;
  if (file.kind === "image") return <div className="source-image scroll-y"><SourceImage file={file} path={path} /></div>;
  if (file.kind === "binary") {
    const details = `${file.mime} · ${file.size.toLocaleString()} bytes`;
    return <div className="source-details source-binary-file">
      <span title={details}>{details}</span>
      <Button variant="text" onClick={() => open()}>Open externally</Button>
    </div>;
  }
  return <Virtualizer className="source-code scroll-isolated">
    {file.kind === "text" ? <File file={{ name: path, contents: file.text }} options={options} />
      : file.patch.includes("\n@@ ") && !file.patch.includes("\ndiff --git ")
        ? <PatchDiff patch={file.patch} options={options} />
        : <pre>{file.patch || "No changes."}</pre>}
  </Virtualizer>;
}

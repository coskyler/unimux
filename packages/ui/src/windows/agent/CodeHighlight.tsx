import { common, createLowlight } from "lowlight";
import { memo, type ReactNode } from "react";

const highlighter = createLowlight(common);
type Token = {type:string; value?:string; properties?:{className?:unknown}; children?:Token[]};
function tokens(nodes:Token[]): ReactNode {
  return nodes.map((node,index)=>node.type === "text" ? node.value : <span key={index} className={Array.isArray(node.properties?.className) ? node.properties.className.join(" ") : undefined}>{tokens(node.children ?? [])}</span>);
}

export default memo(function CodeHighlight({language,text}:{language:string;text:string}) {
  if (text.length > 32*1024 || !highlighter.registered(language)) return <code>{text}</code>;
  try { return <code>{tokens(highlighter.highlight(language,text).children as Token[])}</code>; }
  catch { return <code>{text}</code>; }
});

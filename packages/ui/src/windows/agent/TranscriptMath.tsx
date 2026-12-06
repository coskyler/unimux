import katex from "katex";
import { memo } from "react";

export default memo(function TranscriptMath({tex, display}: {tex: string; display: boolean}) {
  let markup: string;
  try {
    markup = katex.renderToString(tex, {output: "mathml", displayMode: display});
  } catch (error) {
    if (!(error instanceof katex.ParseError)) throw error;
    return <span>{tex}</span>;
  }
  return <span className={display ? "agent-math-display scroll-x" : undefined} dangerouslySetInnerHTML={{__html: markup}}/>;
});

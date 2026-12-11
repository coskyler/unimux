import { getHighlighterIfLoaded, getSharedHighlighter, type DiffsHighlighter } from "@pierre/diffs";
import { Fragment, memo, useEffect, useState } from "react";
import { codeHighlightOptions } from "../../design/codeHighlightOptions";

const { theme, preferredHighlighter } = codeHighlightOptions;

export default memo(function CodeHighlight({ language, text }: { language: string; text: string }) {
  const [highlighter, setHighlighter] = useState(() => getHighlighterIfLoaded({ theme, lang: language }));

  useEffect(() => {
    if (highlighter) return;
    let active = true;
    void getSharedHighlighter({ themes: [theme], langs: [language], preferredHighlighter }).then(
      loaded => { if (active) setHighlighter(loaded); },
      () => { /* Unknown fence languages stay plain text. */ },
    );
    return () => { active = false; };
  }, [language, highlighter]);

  return <code>{highlighter ? highlight(highlighter, language, text) : text}</code>;
});

function highlight(highlighter: DiffsHighlighter, lang: string, text: string) {
  try {
    // The JS grammar can spend its entire first-line budget compiling on cold start.
    // Finish small snippets in full; retain the engine's time budget for larger input.
    const { tokens } = highlighter.codeToTokens(text, { theme, lang, ...(text.length <= 1024 && { tokenizeTimeLimit: 0 }) });
    return tokens.map((line, index) => <Fragment key={index}>
      {index > 0 && "\n"}
      {line.map(({ offset, content, color, fontStyle = 0 }) => <span key={offset} style={{
        color,
        fontStyle: fontStyle & 1 ? "italic" : undefined,
        fontWeight: fontStyle & 2 ? "bold" : undefined,
        textDecorationLine: [fontStyle & 4 && "underline", fontStyle & 8 && "line-through"].filter(Boolean).join(" ") || undefined,
      }}>{content}</span>)}
    </Fragment>);
  } catch {
    return text;
  }
}

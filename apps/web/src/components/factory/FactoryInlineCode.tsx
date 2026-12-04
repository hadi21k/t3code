/** Agent text with its `inline code` shown as T3 Code shows it in chat messages. */
export function FactoryInlineCode(props: { readonly text: string }) {
  const pieces: Array<{ readonly at: number; readonly text: string; readonly code: boolean }> = [];
  let at = 0;
  for (const part of props.text.split(/(`[^`\n]+`)/g)) {
    const code = part.length > 2 && part.startsWith("`") && part.endsWith("`");
    if (part.length > 0) pieces.push({ at, text: code ? part.slice(1, -1) : part, code });
    at += part.length;
  }
  return (
    <span className="chat-markdown">
      {pieces.map((piece) =>
        piece.code ? (
          <code key={piece.at}>{piece.text}</code>
        ) : (
          <span key={piece.at}>{piece.text}</span>
        ),
      )}
    </span>
  );
}

import type { ReactNode } from "react";

/** Bold and code only. Everything else stays plain text, links included. */
function inline(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((part, n) => {
    if (n % 2 === 0) return part;
    return part[0] === "`" ? (
      <code key={n}>{part.slice(1, -1)}</code>
    ) : (
      <strong key={n}>{inline(part.slice(2, -2))}</strong>
    );
  });
}

/** Paragraphs, headings, lists and code blocks of an assistant reply. */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split(/\r?\n/);
  const bullet = /^\s*[-*•]\s+(.*)$/;
  const number = /^\s*(\d+)[.)]\s+(.*)$/;
  let i = 0;
  while (i < lines.length) {
    const key = i;
    const line = lines[i];
    if (!line.trim()) {
      i++;
    } else if (line.trimStart().startsWith("```")) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```"))
        code.push(lines[i++]);
      i++;
      blocks.push(<pre key={key}>{code.join("\n")}</pre>);
    } else if (/^#{1,6}\s/.test(line)) {
      blocks.push(
        <p key={key}>
          <strong>
            {inline(line.replace(/^#+\s+/, "").replaceAll("**", ""))}
          </strong>
        </p>,
      );
      i++;
    } else if (bullet.test(line)) {
      const items = [];
      while (i < lines.length && bullet.test(lines[i]))
        items.push(<li key={i}>{inline(lines[i++].match(bullet)![1])}</li>);
      blocks.push(<ul key={key}>{items}</ul>);
    } else if (number.test(line)) {
      const start = Number(line.match(number)![1]);
      const items = [];
      while (i < lines.length && number.test(lines[i]))
        items.push(<li key={i}>{inline(lines[i++].match(number)![2])}</li>);
      blocks.push(
        <ol key={key} start={start}>
          {items}
        </ol>,
      );
    } else {
      const from = i;
      i++;
      while (
        i < lines.length &&
        lines[i].trim() &&
        !bullet.test(lines[i]) &&
        !number.test(lines[i]) &&
        !/^\s*(```|#{1,6}\s)/.test(lines[i])
      )
        i++;
      blocks.push(<p key={key}>{inline(lines.slice(from, i).join("\n"))}</p>);
    }
  }
  return <div className="markdown">{blocks}</div>;
}

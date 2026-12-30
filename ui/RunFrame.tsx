import { useEffect, useRef, type ReactNode } from "react";
import "./run-page.css";

const two = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) =>
  d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
/** The same day names and 24-hour clock as the run list. */
export function Started({ created }: { created: number }) {
  const at = new Date(created * 1000);
  const now = new Date();
  const key = dayKey(at);
  const day =
    key === dayKey(now)
      ? "Today"
      : key ===
          dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
        ? "Yesterday"
        : key;
  return (
    <time dateTime={at.toISOString()} title={at.toLocaleString()}>
      {day} {two(at.getHours())}:{two(at.getMinutes())}
    </time>
  );
}

/** A link to a page of the repository on GitHub. Other projects have a key
 *  without an owner, and nothing to link to. */
export function OnGitHub({
  repo,
  to,
  children,
}: {
  repo: string;
  to: string;
  children: ReactNode;
}) {
  if (!repo.includes("/")) return children;
  return (
    <a
      href={"https://github.com/" + repo + to}
      target="_blank"
      rel="noreferrer"
    >
      {children}
    </a>
  );
}

export function Facts({
  title = "Details",
  facts,
}: {
  title?: string;
  facts: [string, ReactNode][];
}) {
  return (
    <div className="runFacts">
      <h3>{title}</h3>
      <dl>
        {facts.map(([name, value], i) => (
          <div key={i}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The page of one run or one Slack request. */
export function RunFrame({
  id,
  title,
  from,
  back,
  tools,
  alerts,
  children,
}: {
  id: number;
  title: string;
  /** The page this one was opened from. The back button names it. */
  from: string;
  back: () => void;
  tools?: ReactNode;
  /** Server-wide notices and the last error, shown under the toolbar. */
  alerts: ReactNode;
  children: ReactNode;
}) {
  const page = useRef<HTMLElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  // Each run starts at its top, also when the chain moves to a sibling.
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
    window.scrollTo(0, 0);
  }, [id]);
  // The row that opened this page is hidden now. Continue from the top.
  useEffect(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active.offsetParent === null)
      leave.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className="body runPage" ref={page}>
      <header>
        <button
          ref={leave}
          className="runBack"
          aria-label={"Back to " + from}
          onClick={back}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m15 6-6 6 6 6" />
          </svg>
          {from}
        </button>
        <h2>{title}</h2>
        {tools}
      </header>
      {alerts}
      <div className="runGrid">{children}</div>
    </section>
  );
}

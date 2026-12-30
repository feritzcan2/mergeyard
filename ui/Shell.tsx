import { useEffect, useRef, useState, type ReactNode } from "react";
import { CopyField } from "./CopyField";
import { Dots } from "./Dots";
import "./update.css";

export function Brand() {
  return (
    <strong>
      <picture>
        <source media="(max-width: 620px)" srcSet="/favicon.svg" />
        <img src="/mergeyard-logo.svg" alt="MergeYard" />
      </picture>
    </strong>
  );
}

/** What the chosen project narrows down, and what the whole server shares.
 *  They list page indexes, so their order is independent of the router. */
const ofProject = [4, 14, 0, 1, 12, 6];
const shared = [
  ["Server", [7, 11, 10, 3, 8]],
  ["Integrations", [5, 9, 13]],
] as const;
/** Needs attention is listed only while something waits there. */
const urgent = 1;

/**
 * Mac source-list sidebar. The pages of the chosen project stand in one frame
 * with that choice, so nothing outside of it looks as if it would change too.
 * Nav items stay plain buttons named by their label.
 */
export function Sidebar({
  pages,
  shows,
  page,
  go,
  icon,
  counts = {},
  needs = {},
  work = [],
  draft = false,
  assistant,
  switcher,
  connected,
  build,
  update,
  unreachable,
  install,
  signOut,
}: {
  pages: readonly string[];
  /** Whether this person has the page. */
  shows: (index: number) => boolean;
  page: number;
  go: (index: number) => void;
  icon: (index: number) => ReactNode;
  counts?: Record<number, number>;
  /** What a page waits for, in words instead of its count. */
  needs?: Record<number, string>;
  /** What goes on in Runs, as in 2 active and 3 queued. */
  work?: [count: number, word: string][];
  draft?: boolean;
  /** Shows the conversation, while Assistant works. */
  assistant?: () => void;
  switcher?: ReactNode;
  connected: boolean;
  /** The server's version, and the one that it installs next. */
  build?: string;
  update?: Update | null;
  /** Why the server cannot open its own address. */
  unreachable?: string | null;
  /** Installs the update without the wait. Missing if this person may not. */
  install?: (build: string) => void;
  signOut: () => void;
}) {
  // On a narrow screen the pages are behind a button.
  const [open, show] = useState(false);
  useEffect(() => show(false), [page]);
  const waiting = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const going = work.filter(([count]) => count);
  const item = (index: number) => {
    const label = pages[index];
    return (
      <button
        key={index}
        className={
          (page === index ? "active" : "") + (index === urgent ? " urgent" : "")
        }
        aria-current={page === index ? "page" : undefined}
        onClick={() => {
          show(false);
          go(index);
        }}
      >
        {icon(index)}
        {label}
        {index === 4 && draft && (
          <i aria-hidden="true" className="draftDot" title="Unsaved workflow" />
        )}
        {index === 0 && going.length > 0 && (
          <span
            className="navWork"
            title={going.map((part) => part.join(" ")).join(", ")}
          >
            {going.map(([count, word]) => (
              <span key={word}>
                {count}
                <span> {word}</span>
              </span>
            ))}
          </span>
        )}
        {counts[index] ? <em>{needs[index] ?? counts[index]}</em> : null}
      </button>
    );
  };
  return (
    <aside
      className={open ? "open" : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape") show(false);
      }}
    >
      <Brand />
      <button
        className="asideMenu"
        aria-expanded={open}
        aria-label={waiting ? "Menu, " + waiting + " waiting" : "Menu"}
        onClick={() => show(!open)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path
            d={open ? "m4 4 8 8M12 4l-8 8" : "M2.5 4.5h11M2.5 8h11M2.5 11.5h11"}
          />
        </svg>
        Menu
        {waiting > 0 && !open && <em>{waiting}</em>}
      </button>
      <div className="projectScope">
        {switcher}
        <nav aria-label="Project">
          {ofProject
            .filter((n) => shows(n) && (n !== urgent || counts[n]))
            .map(item)}
          {assistant && (
            <button
              className="navAssistant"
              title="Show the conversation"
              onClick={() => {
                show(false);
                assistant();
              }}
            >
              <Dots />
              Assistant
              <span className="navWork">Working</span>
            </button>
          )}
        </nav>
      </div>
      {shared.map(
        ([name, all]) =>
          all.some(shows) && (
            <nav aria-label={name} key={name}>
              <span className="caption" aria-hidden="true">
                {name}
              </span>
              {all.filter(shows).map(item)}
            </nav>
          ),
      )}
      {unreachable && (
        <div className="updateNote problem" role="alert">
          <b>Jobs cannot reach MergeYard</b>
          <span>
            This server cannot open its own address {location.origin}. Jobs and
            Assistant on it need that.
          </span>
          <span>{unreachable}</span>
        </div>
      )}
      <UpdateNote
        build={build}
        update={update}
        install={install}
        draft={draft}
      />
      <footer>
        <span>
          <i className={connected ? "Done" : ""} />
          {connected ? "Connected" : "Reconnecting"}
        </span>
        <button onClick={signOut}>Sign out</button>
      </footer>
    </aside>
  );
}

export type Update = {
  build: string;
  state: "waiting" | "asked" | "manual" | "failed" | "off";
  reason?: string;
  /** Installs it on the server. */
  command?: string;
};
const news = {
  waiting: [
    "Update available",
    "Installs when nothing is running and nobody has changed anything for 5 minutes.",
  ],
  asked: ["Update starts soon", "Installs as soon as nothing is running."],
  manual: ["Update available", "Run its ./install.sh on the server."],
  off: ["Update available", "To install it, run this on the server:"],
  failed: ["Update failed", "The server stays on its earlier version."],
};

/** Says that there is an update. After it, the page still has the earlier code
 *  and loads again by itself, but not if someone would lose a text. */
function UpdateNote({
  build,
  update,
  install,
  draft,
}: {
  build?: string;
  update?: Update | null;
  install?: (build: string) => void;
  draft: boolean;
}) {
  const loaded = useRef(build);
  loaded.current ??= build;
  const old = !!build && build !== loaded.current;
  useEffect(() => {
    const writing =
      draft ||
      document.activeElement?.matches("input, textarea, select") ||
      [...document.querySelectorAll("textarea")].some((t) => t.value.trim());
    if (old && !writing) location.reload();
  }, [old]);
  if (old)
    return (
      <div className="updateNote" role="status">
        <b>MergeYard was updated</b>
        <button onClick={() => location.reload()}>Reload the page</button>
      </div>
    );
  if (!update) return null;
  const [title, text] = news[update.state];
  return (
    <div className="updateNote" role="status" title={update.build}>
      <b>{title}</b>
      <span>{update.reason ?? text}</span>
      {update.state === "waiting" && install && (
        <button onClick={() => install(update.build)}>Install now</button>
      )}
      {update.command && (
        <CopyField label="Update command" value={update.command} />
      )}
    </div>
  );
}

/** Window toolbar: title on the left, actions right. */
export function Toolbar({
  scope,
  title,
  children,
}: {
  /** The project that the page is about. Pages of the server have none. */
  scope?: string;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header>
      <h2 className={scope && "scoped"}>
        {scope && (
          <>
            <span>{scope}</span>
            <span>/</span>
          </>
        )}
        {title}
      </h2>
      {children}
    </header>
  );
}

/** Empty state: optional glyph, one heading, one line of help, then actions. */
export function Empty({
  icon,
  title,
  children,
  actions,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="empty">
      {icon}
      <h1>{title}</h1>
      {children && <p>{children}</p>}
      {actions}
    </div>
  );
}

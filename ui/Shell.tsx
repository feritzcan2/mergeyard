import { useEffect, useRef, useState, type ReactNode } from "react";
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
const ofProject = [4, 0, 1, 6];
const ofServer = [7, 5, 9, 10, 3, 8];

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
  work = [],
  draft = false,
  switcher,
  connected,
  build,
  update,
  signOut,
}: {
  pages: readonly string[];
  /** Whether this person has the page. */
  shows: (index: number) => boolean;
  page: number;
  go: (index: number) => void;
  icon: (index: number) => ReactNode;
  counts?: Record<number, number>;
  /** What goes on in Runs, as in 2 active and 3 queued. */
  work?: [count: number, word: string][];
  draft?: boolean;
  switcher?: ReactNode;
  connected: boolean;
  /** The server's version, and the one that it installs next. */
  build?: string;
  update?: string | null;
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
        className={page === index ? "active" : ""}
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
        {counts[index] ? <em>{counts[index]}</em> : null}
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
        <nav aria-label="Project">{ofProject.filter(shows).map(item)}</nav>
      </div>
      {ofServer.some(shows) && (
        <nav aria-label="Server">
          <span className="caption" aria-hidden="true">
            Server
          </span>
          {ofServer.filter(shows).map(item)}
        </nav>
      )}
      <UpdateNote build={build} update={update} />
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

/** Says that an update waits. After it, the page still has the earlier code and
 *  loads again by itself, but not while someone is writing. */
function UpdateNote({
  build,
  update,
}: {
  build?: string;
  update?: string | null;
}) {
  const loaded = useRef(build);
  loaded.current ??= build;
  const old = !!build && build !== loaded.current;
  useEffect(() => {
    if (old && !document.activeElement?.matches("input, textarea, select"))
      location.reload();
  }, [old]);
  if (old)
    return (
      <div className="updateNote" role="status">
        <b>MergeYard was updated</b>
        <button onClick={() => location.reload()}>Reload the page</button>
      </div>
    );
  if (!update) return null;
  return (
    <div className="updateNote" role="status" title={update}>
      <b>Update available</b>
      <span>Installs as soon as no job is running.</span>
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

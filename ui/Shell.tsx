import { useEffect, useState, type ReactNode } from "react";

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

/**
 * Mac source-list sidebar. `groups` lists page indexes in display order, so
 * the order here is independent of `pages` and the router. Indexes at or past
 * `visible` are hidden; nav items stay plain buttons named by their label.
 */
export function Sidebar({
  pages,
  visible = pages.length,
  page,
  go,
  icon,
  counts = {},
  draft = false,
  groups = [
    { label: "Workspace", items: [0, 1, 4, 2] },
    { label: "Integrations", items: [5, 9] },
    { label: "Administration", items: [7, 3, 10, 8] },
  ],
  switcher,
  connected,
  signOut,
}: {
  pages: readonly string[];
  visible?: number;
  page: number;
  go: (index: number) => void;
  icon: (index: number) => ReactNode;
  counts?: Record<number, number>;
  draft?: boolean;
  groups?: { label: string; items: number[] }[];
  switcher?: ReactNode;
  connected: boolean;
  signOut: () => void;
}) {
  // On a narrow screen the pages are behind a button.
  const [open, show] = useState(false);
  useEffect(() => show(false), [page]);
  const waiting = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const shown = groups
    .map((group) => ({
      label: group.label,
      items: group.items.filter((index) => index < visible && pages[index]),
    }))
    .filter((group) => group.items.length);
  return (
    <aside
      className={open ? "open" : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape") show(false);
      }}
    >
      <Brand />
      {switcher}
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
      {shown.map((group, place) => {
        return (
          <nav key={group.label} aria-label={group.label}>
            <span className="caption" aria-hidden="true">
              {group.label}
            </span>
            {group.items.map((index) => {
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
                    <i
                      aria-hidden="true"
                      className="draftDot"
                      title="Unsaved workflow"
                    />
                  )}
                  {counts[index] ? <em>{counts[index]}</em> : null}
                </button>
              );
            })}
          </nav>
        );
      })}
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

/** Window toolbar: title on the left, actions right. */
export function Toolbar({
  title,
  children,
}: {
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header>
      <h2>{title}</h2>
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

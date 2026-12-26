import type { ReactNode } from "react";

export function Brand() {
  return (
    <strong>
      <b aria-hidden="true">M</b>MergeYard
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
  groups = [
    { label: "Workspace", items: [0, 1, 6, 4, 2] },
    { label: "Administration", items: [7, 3, 5, 8] },
  ],
  connected,
  signOut,
}: {
  pages: readonly string[];
  visible?: number;
  page: number;
  go: (index: number) => void;
  icon: (index: number) => ReactNode;
  counts?: Record<number, number>;
  groups?: { label: string; items: number[] }[];
  connected: boolean;
  signOut: () => void;
}) {
  const shown = groups
    .map((group) => ({
      label: group.label,
      items: group.items.filter((index) => index < visible && pages[index]),
    }))
    .filter((group) => group.items.length);
  return (
    <aside>
      <Brand />
      {shown.map((group) => {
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
                  onClick={() => go(index)}
                >
                  {icon(index)}
                  {label}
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

/** Window toolbar: title on the left, actions pushed right. */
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

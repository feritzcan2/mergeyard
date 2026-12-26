import type { ReactNode } from "react";

export function Brand() {
  return (
    <strong>
      <b aria-hidden="true">M</b>MergeYard
    </strong>
  );
}

/**
 * Mac source-list sidebar. `groups` splits the visible pages into captioned
 * sections by start index; nav items stay plain buttons named by their label.
 */
export function Sidebar({
  pages,
  visible = pages.length,
  page,
  go,
  icon,
  counts = {},
  groups = [
    { from: 0, label: "Workspace" },
    { from: 3, label: "Administration" },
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
  groups?: { from: number; label: string }[];
  connected: boolean;
  signOut: () => void;
}) {
  const shown = groups.filter((group) => group.from < visible);
  return (
    <aside>
      <Brand />
      {shown.map((group, n) => {
        const end = Math.min(shown[n + 1]?.from ?? visible, visible);
        return (
          <nav key={group.label} aria-label={group.label}>
            <span className="caption" aria-hidden="true">
              {group.label}
            </span>
            {pages.slice(group.from, end).map((label, offset) => {
              const index = group.from + offset;
              return (
                <button
                  key={label}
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

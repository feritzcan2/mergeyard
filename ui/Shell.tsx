import { useLayoutEffect, useRef, type ReactNode } from "react";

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
    { label: "Integrations", items: [11, 9] },
    { label: "Administration", items: [7, 3, 10, 5, 8] },
  ],
  work = [],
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
  /** Work in progress that has no step on the workflow map. */
  work?: { id: number; label: string; title: string; open: () => void }[];
  switcher?: ReactNode;
  connected: boolean;
  signOut: () => void;
}) {
  const strip = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = strip.current;
    if (!nav) return;
    function reveal() {
      const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!nav || !current || nav.scrollWidth <= nav.clientWidth) return;
      const bounds = nav.getBoundingClientRect();
      const item = current.getBoundingClientRect();
      if (item.left < bounds.left || item.right > bounds.right)
        nav.scrollLeft +=
          item.left - bounds.left + (item.width - bounds.width) / 2;
    }
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    reveal();
    return () => observer.disconnect();
  }, [page]);
  const shown = groups
    .map((group) => ({
      label: group.label,
      items: group.items.filter((index) => index < visible && pages[index]),
    }))
    .filter((group) => group.items.length);
  return (
    <aside ref={strip}>
      <Brand />
      {switcher}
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
                  onClick={() => go(index)}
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
            {place === 0 &&
              work.map((item) => (
                <button
                  key={"work" + item.id}
                  className="liveWork"
                  title={item.title}
                  onClick={item.open}
                >
                  <i aria-hidden="true" />
                  {item.label}
                </button>
              ))}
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

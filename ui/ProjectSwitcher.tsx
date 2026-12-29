import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import "./project-switcher.css";

const KEY = "mergeyard-project";
export const rememberProject = (repo: string) =>
  localStorage.setItem(KEY, repo);
/** The project that this browser chose last, or the first one before that. */
export function lastProject(projects: readonly { repo: string }[]) {
  const last = localStorage.getItem(KEY);
  return (projects.find((p) => p.repo === last) ?? projects[0])?.repo ?? "";
}

const short = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);
const owner = (repo: string) => repo.slice(0, repo.lastIndexOf("/"));

function Avatar({ name }: { name?: string }) {
  return (
    <span className={"projectAvatar" + (name ? "" : " all")} aria-hidden="true">
      {name ? (
        [...name][0].toUpperCase()
      ) : (
        <svg viewBox="0 0 16 16" fill="currentColor">
          <path d="M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z" />
        </svg>
      )}
    </span>
  );
}

type Listed = {
  repo: string;
  /** Its chosen name. Others go by their repository. */
  name?: string | null;
  /** Where its repository is. */
  address: string;
  /** How much of it waits for this person. */
  waiting: number;
  /** Why its pull requests cannot be watched now. */
  error?: string | null;
  manual: boolean;
};

/** Sidebar project scope. An empty `value` means every project. */
export function ProjectSwitcher({
  projects,
  value,
  choose,
  add,
}: {
  projects: readonly Listed[];
  value: string;
  choose: (repo: string) => void;
  add?: () => void;
}) {
  const title = (p: Listed) => p.name || short(p.repo);
  const chosen = projects.find((p) => p.repo === value);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // The sidebar scrolls, so the menu is placed against the window instead.
  const [place, setPlace] = useState<{ top: number; left: number }>();
  const isOpen = !!place;
  const label = chosen
    ? title(chosen)
    : value
      ? "Choose a project"
      : "All projects";
  function open() {
    const box = trigger.current?.getBoundingClientRect();
    if (box) setPlace({ top: box.bottom + 4, left: box.left });
  }
  function close(refocus = true) {
    setPlace(undefined);
    if (refocus) trigger.current?.focus();
  }
  useEffect(() => {
    if (!isOpen) return;
    const item =
      menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      menu.current?.querySelector<HTMLElement>("button");
    item?.focus();
    const dismiss = () => setPlace(undefined);
    window.addEventListener("resize", dismiss);
    return () => window.removeEventListener("resize", dismiss);
  }, [isOpen]);
  function keys(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return close();
    }
    if (e.key === "Tab") return close();
    const items = [...(menu.current?.querySelectorAll("button") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = {
      ArrowDown: (at + 1) % items.length,
      ArrowUp: (at - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    items[next]?.focus();
  }
  const option = (p?: Listed) => {
    const repo = p?.repo ?? "";
    const notes = [
      p?.error,
      p?.manual && "Runs only what you start",
      p?.waiting &&
        p.waiting + (p.waiting === 1 ? " needs" : " need") + " attention",
    ].filter(Boolean);
    return (
      <button
        key={repo}
        type="button"
        role="menuitemradio"
        aria-checked={repo === value}
        aria-label={repo || "All projects"}
        aria-description={notes.join(". ") || undefined}
        title={[p?.address, ...notes].join("\n") || undefined}
        onClick={() => {
          close();
          choose(repo);
        }}
      >
        <Avatar name={p && title(p)} />
        <span className="projectCopy">
          <span>{p ? title(p) : "All projects"}</span>
          {p && <small>{p.name ? p.address : owner(repo)}</small>}
        </span>
        {p?.error ? (
          <small className="bad">Error</small>
        ) : (
          p?.manual && <small>Manual</small>
        )}
        {!!p?.waiting && <em>{p.waiting}</em>}
        <span className="projectMark" aria-hidden="true">
          {repo === value && "✓"}
        </span>
      </button>
    );
  };
  return (
    <>
      <div className="projectSwitcher">
        <button
          ref={trigger}
          type="button"
          className="projectTrigger"
          aria-label={"Switch project: " + (chosen?.repo ?? label)}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          title={value || undefined}
          onClick={() => (isOpen ? close() : open())}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown") return;
            e.preventDefault();
            open();
          }}
        >
          <Avatar name={chosen && title(chosen)} />
          <span className="projectCopy">
            <span>{label}</span>
          </span>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor">
            <path d="m4.5 6.5 3.5 3.5 3.5-3.5" strokeWidth="1.4" />
          </svg>
        </button>
      </div>
      {place && (
        <>
          <div className="projectBackdrop" onClick={() => close(false)} />
          <div
            ref={menu}
            className="projectMenu"
            role="menu"
            aria-label="Projects"
            style={place}
            onKeyDown={keys}
          >
            {projects.length > 1 && (
              <>
                {option()}
                <hr />
              </>
            )}
            <div className="projectOptions" role="presentation">
              {projects.map((p) => option(p))}
            </div>
            {add && (
              <>
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    close(false);
                    add();
                  }}
                >
                  <span className="projectAvatar all" aria-hidden="true">
                    +
                  </span>
                  Add project…
                </button>
              </>
            )}
          </div>
        </>
      )}
    </>
  );
}

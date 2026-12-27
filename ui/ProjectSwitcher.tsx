import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import "./project-switcher.css";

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

/** Sidebar project scope. An empty `value` means every project. */
export function ProjectSwitcher({
  projects,
  names = {},
  value,
  choose,
  add,
}: {
  projects: readonly string[];
  /** Chosen names by repository. Others go by their repository. */
  names?: Record<string, string>;
  value: string;
  choose: (repo: string) => void;
  add?: () => void;
}) {
  const title = (repo: string) => names[repo] || short(repo);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // The sidebar scrolls, so the menu is placed against the window instead.
  const [place, setPlace] = useState<{ top: number; left: number }>();
  const isOpen = !!place;
  const known = !value || projects.includes(value);
  const label = !known
    ? "Choose a project"
    : value
      ? title(value)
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
  const option = (repo: string) => (
    <button
      key={repo}
      type="button"
      role="menuitemradio"
      aria-checked={repo === value}
      aria-label={repo || "All projects"}
      title={repo || undefined}
      onClick={() => {
        close();
        choose(repo);
      }}
    >
      <Avatar name={repo && title(repo)} />
      <span className="projectCopy">
        <span>{repo ? title(repo) : "All projects"}</span>
        {repo && <small>{names[repo] ? repo : owner(repo)}</small>}
      </span>
      <span className="projectMark" aria-hidden="true">
        {repo === value && "✓"}
      </span>
    </button>
  );
  return (
    <>
      <div className="projectSwitcher">
        <button
          ref={trigger}
          type="button"
          className="projectTrigger"
          aria-label={"Switch project: " + (known && value ? value : label)}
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
          <Avatar name={known && value ? title(value) : undefined} />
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
            {option("")}
            <hr />
            <div className="projectOptions" role="presentation">
              {projects.map(option)}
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

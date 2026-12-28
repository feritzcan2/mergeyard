import { useId, useRef, useState, type ReactNode } from "react";
import "./tabs.css";

/** Shows one part of a page at a time. The others keep what was typed there. */
export function Tabs({
  label,
  tabs,
}: {
  label: string;
  tabs: {
    name: string;
    /** Something in it waits for a person. */
    waits?: boolean;
    content: ReactNode;
  }[];
}) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(0);
  function move(to: number) {
    const next = (to + tabs.length) % tabs.length;
    setOpen(next);
    list.current?.querySelectorAll("button")[next].focus();
  }
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label} ref={list}>
        {tabs.map((tab, i) => (
          <button
            key={tab.name}
            type="button"
            role="tab"
            id={id + "tab" + i}
            aria-controls={id + "panel" + i}
            aria-selected={i === open}
            tabIndex={i === open ? 0 : -1}
            onClick={() => setOpen(i)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") move(i + 1);
              if (e.key === "ArrowLeft") move(i - 1);
            }}
          >
            {tab.name}
            {tab.waits && (
              <span role="img" aria-label="Needs attention">
                ●
              </span>
            )}
          </button>
        ))}
      </div>
      {tabs.map((tab, i) => (
        <div
          key={tab.name}
          role="tabpanel"
          id={id + "panel" + i}
          aria-labelledby={id + "tab" + i}
          hidden={i !== open}
        >
          {tab.content}
        </div>
      ))}
    </>
  );
}

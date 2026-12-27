import { useEffect, useRef, useState } from "react";
import { span } from "./RunChain";
import "./activity.css";

export type Entry = {
  id: number;
  kind: "command" | "note" | "tool";
  title: string;
  body: string | null;
  ok: boolean | null;
  created: number;
  finished: number | null;
};
function took(entry: Entry) {
  return span((entry.finished ?? Date.now() / 1000) - entry.created);
}
/** The recorded steps of an agent. Follows them while it is active. Without
 * an address there are none. */
export function useEntries(
  url: string | undefined,
  active: boolean,
  pause = 2000,
) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!url) return setEntries([]);
    const controller = new AbortController();
    let timer: number | undefined;
    async function load(address: string) {
      try {
        const res = await fetch(address, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw Error();
        const next: Entry[] = await res.json();
        if (controller.signal.aborted) return;
        setEntries(next);
        setError(false);
      } catch {
        if (controller.signal.aborted) return;
        setError(true);
      }
      if (active) timer = window.setTimeout(() => load(address), pause);
    }
    load(url);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, active, pause]);
  return { entries, error };
}
/** What a coding agent did. Follows the job while it is active. */
export function Activity({ id, active }: { id: number; active: boolean }) {
  const { entries, error } = useEntries(
    "/api/v1/runs/" + id + "/activity",
    active,
  );
  if (error && !entries.length)
    return <p role="alert">Could not load the agent's activity.</p>;
  if (!entries.length) return null;
  return (
    <section aria-label="Agent activity">
      <h4>Agent activity</h4>
      <Steps entries={entries} active={active} />
    </section>
  );
}
/** The list stays at its end while the agent works, until someone scrolls. */
export function Steps({
  entries,
  active,
}: {
  entries: Entry[];
  active: boolean;
}) {
  const list = useRef<HTMLOListElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (active && follow.current && list.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [entries, active]);
  return (
    <div className="agentActivity">
      <ol
        ref={list}
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {entries.map((entry) =>
          entry.kind === "note" ? (
            <li key={entry.id} className="acNote">
              {entry.title}
            </li>
          ) : (
            <li key={entry.id}>
              <details>
                <summary>
                  <code>{entry.title.split("\n")[0]}</code>
                  <span className={entry.ok === false ? "acFailed" : undefined}>
                    {entry.finished == null
                      ? active
                        ? "Running · " + took(entry)
                        : "Stopped"
                      : (entry.ok ? "" : "Failed · ") + took(entry)}
                  </span>
                </summary>
                {entry.title.includes("\n") && <pre>{entry.title}</pre>}
                {entry.body && <pre>{entry.body}</pre>}
              </details>
            </li>
          ),
        )}
      </ol>
    </div>
  );
}

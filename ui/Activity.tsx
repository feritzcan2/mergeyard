import { useEffect, useRef, useState } from "react";
import { span } from "./RunChain";
import "./activity.css";

export type Entry = {
  id: number;
  /** Assistant works for the job between `repair` and `repaired`. */
  kind: "command" | "note" | "tool" | "repair" | "repaired";
  title: string;
  body: string | null;
  ok: boolean | null;
  created: number;
  finished: number | null;
};
function took(entry: Entry) {
  return span((entry.finished ?? Date.now() / 1000) - entry.created);
}
/** What an address says. Asks again and again while it is active. Without an
 *  address it stays `empty`, which has to be the same value each time. */
export function useLive<T>(
  url: string | undefined,
  active: boolean,
  empty: T,
  pause = 2000,
) {
  const [value, setValue] = useState(empty);
  const [error, setError] = useState(false);
  const shown = useRef(url);
  useEffect(() => {
    // What another address said does not belong here.
    if (shown.current !== url) setValue(empty);
    shown.current = url;
    if (!url) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function load(address: string) {
      try {
        const res = await fetch(address, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw Error();
        const next: T = await res.json();
        if (controller.signal.aborted) return;
        setValue(next);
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
  }, [url, active, empty, pause]);
  return { value, error };
}
const none: Entry[] = [];
/** The recorded steps of an agent. */
export function useEntries(
  url: string | undefined,
  active: boolean,
  pause?: number,
) {
  const { value, error } = useLive(url, active, none, pause);
  return { entries: value, error };
}
/** What Assistant did for the job, apart from the work of the job itself. */
export function splitRepair(entries: Entry[]) {
  // It can work for the job more than once. The last time counts.
  const kinds = entries.map((e) => e.kind);
  const start = kinds.lastIndexOf("repair");
  const end = kinds.indexOf("repaired", Math.max(start, 0));
  if (start < 0 && end < 0) return { others: entries };
  const last = end < 0 ? entries.length : end;
  // The agent's own report of the problem is the first thing in the repair.
  const before = entries.slice(0, Math.max(start, 0));
  if (before.at(-1)?.title.includes('"technicalError"')) before.pop();
  return {
    repair: {
      problem: entries[start],
      steps: entries.slice(start + 1, last),
      result: entries[end],
    },
    others: [
      ...before.map((e) =>
        e.kind === "repair" || e.kind === "repaired"
          ? { ...e, kind: "note" as const, title: "Assistant: " + e.title }
          : e,
      ),
      ...entries.slice(last + 1),
    ],
  };
}
/** Assistant at work on what keeps the job from its own work. */
export function Repair({
  problem,
  steps,
  result,
  active,
  answer,
}: NonNullable<ReturnType<typeof splitRepair>["repair"]> & {
  active: boolean;
  /** Opens the conversation, where Assistant asks for what is missing. */
  answer?: () => void;
}) {
  const live = active && !result;
  return (
    <section className="acRepair" aria-label="Assistant">
      <h3 role="status">
        {live
          ? "Assistant is solving a technical problem"
          : result?.ok
            ? "Repaired by Assistant"
            : result
              ? "Assistant could not solve it alone"
              : "Assistant was stopped"}
        {live && problem && <span>{took(problem)}</span>}
      </h3>
      {result && <p>{result.title}</p>}
      {answer && (
        <button className="primary" onClick={answer}>
          Answer Assistant
        </button>
      )}
      {problem && (
        <details>
          <summary>What went wrong</summary>
          <p>{problem.title}</p>
        </details>
      )}
      {steps.length > 0 &&
        (live ? (
          <Steps entries={steps} active />
        ) : (
          <details>
            <summary>What Assistant did</summary>
            <Steps entries={steps} active={false} />
          </details>
        ))}
    </section>
  );
}
/** What the computer did to start the job, and then the coding agent. */
export function Activity({
  entries,
  error,
  active,
}: {
  entries: Entry[];
  error: boolean;
  active: boolean;
}) {
  if (error && !entries.length)
    return <p role="alert">Could not load the activity.</p>;
  if (!entries.length) return null;
  return (
    <section aria-label="Activity">
      <h4>Activity</h4>
      <Steps entries={entries} active={active} />
    </section>
  );
}
/** Output that still grows stays at its end. */
export function Output({ text, live }: { text: string; live: boolean }) {
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (live && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text, live]);
  return <pre ref={box}>{text}</pre>;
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
        {entries.map((entry) => {
          const live = active && entry.finished == null;
          return entry.kind === "note" ? (
            <li key={entry.id} className="acNote">
              {entry.title}
            </li>
          ) : (
            <li key={entry.id}>
              <details open={live && !!entry.body}>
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
                {entry.body && <Output text={entry.body} live={live} />}
              </details>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

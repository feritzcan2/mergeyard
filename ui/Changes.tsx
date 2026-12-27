import { useEffect, useRef, useState, type ReactNode } from "react";
import "./changes.css";

export type FileChange = {
  path: string;
  status: "added" | "modified" | "deleted";
  before: string | null;
  after: string | null;
  partial?: boolean;
  text?: boolean;
  executable?: boolean;
  modeOnly?: boolean;
  test: boolean;
};
type Line = { kind: "same" | "old" | "new" | "gap"; text: string };

/** Changed lines with three lines of context. */
function compare(before: string, after: string): Line[] {
  const split = (text: string) =>
    text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const a = split(before),
    b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const x = a.slice(start, a.length - end),
    y = b.slice(start, b.length - end);
  const lines: Line[] = a
    .slice(0, start)
    .map((text) => ({ kind: "same", text }));
  // Very large rewrites are shown as one replaced block.
  if (x.length * y.length > 4_000_000) {
    x.forEach((text) => lines.push({ kind: "old", text }));
    y.forEach((text) => lines.push({ kind: "new", text }));
  } else {
    const width = y.length + 1;
    const common = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        common[i * width + j] =
          x[i] === y[j]
            ? common[(i + 1) * width + j + 1] + 1
            : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    let i = 0,
      j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        lines.push({ kind: "same", text: x[i++] });
        j++;
      } else if (
        j === y.length ||
        (i < x.length &&
          common[(i + 1) * width + j] >= common[i * width + j + 1])
      )
        lines.push({ kind: "old", text: x[i++] });
      else lines.push({ kind: "new", text: y[j++] });
    }
  }
  a.slice(a.length - end).forEach((text) => lines.push({ kind: "same", text }));
  const near = new Uint8Array(lines.length);
  lines.forEach((line, n) => {
    if (line.kind !== "same")
      near.fill(1, Math.max(0, n - 3), Math.min(lines.length, n + 4));
  });
  const out: Line[] = [];
  lines.forEach((line, n) => {
    if (near[n]) out.push(line);
    else if (out.at(-1)?.kind !== "gap") out.push({ kind: "gap", text: "⋯" });
  });
  return out;
}

const marks = { same: " ", old: "-", new: "+", gap: " " };
function File({ file, open }: { file: FileChange; open: boolean }) {
  const [shown, show] = useState(open);
  const readable = file.partial || file.text;
  const lines =
    shown && readable && !file.modeOnly
      ? compare(file.before ?? "", file.after ?? "")
      : [];
  return (
    <details open={open} onToggle={(e) => show(e.currentTarget.open)}>
      <summary>
        <span className={"chStatus " + file.status}>
          {file.status === "added"
            ? "Added"
            : file.status === "deleted"
              ? "Deleted"
              : "Changed"}
        </span>
        <code>{file.path}</code>
        {file.test && <span className="chTest">Test</span>}
      </summary>
      {file.partial && <small>Shows only the replaced text.</small>}
      {file.modeOnly ? (
        <p>
          {file.executable
            ? "Made executable. The content is unchanged."
            : "The content is unchanged."}
        </p>
      ) : !readable ? (
        <p>Binary or very large file. No preview is available.</p>
      ) : (
        <pre className="chLines">
          {lines.map((line, n) => (
            <span key={n} className={line.kind}>
              {marks[line.kind] + " " + line.text + "\n"}
            </span>
          ))}
        </pre>
      )}
    </details>
  );
}

export function Changes({
  id,
  push,
  approve,
  decline,
}: {
  id: number;
  push?: boolean;
  approve?: () => void;
  /** Shown beside Approve, and alone when there is nothing to approve. */
  decline?: ReactNode;
}) {
  const [files, setFiles] = useState<FileChange[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/v1/runs/" + id + "/draft", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw Error();
        setFiles(await res.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [id]);
  const alone = decline ? <div className="chDecide">{decline}</div> : null;
  if (error)
    return (
      <>
        <p role="alert">
          Could not load the changes. Reopen this run to retry.
        </p>
        {alone}
      </>
    );
  if (!files.length) return alone;
  const tests = files.filter((f) => f.test).length;
  return (
    <section className="changes" aria-label="Changed files">
      <h2>
        {files.length} changed {files.length === 1 ? "file" : "files"}
      </h2>
      {tests > 0 && (
        <p>
          {tests === 1 ? "1 is a test file" : tests + " are test files"}. Check
          that the tests still verify the right behavior.
        </p>
      )}
      {files.map((file, n) => (
        <File key={n + file.path} file={file} open={files.length <= 3} />
      ))}
      {(approve || decline) && (
        <div className="chDecide">
          {approve && (
            <button
              className="primary"
              onClick={() => {
                if (
                  confirm(
                    push
                      ? "Add this change to the pull request branch as a new commit? This may trigger repository CI with access to secrets."
                      : "Create a branch and open a draft PR? This may trigger repository CI with access to secrets.",
                  )
                )
                  approve();
              }}
            >
              {push ? "Approve and push to PR" : "Approve and open draft PR"}
            </button>
          )}
          {decline}
        </div>
      )}
    </section>
  );
}

export type Entry = {
  id: number;
  kind: "command" | "submit" | "note" | "tool";
  title: string;
  body: string | null;
  ok: boolean | null;
  created: number;
  finished: number | null;
};
const labels = {
  command: "",
  submit: "Submit",
  note: "",
  tool: "",
};
function took(entry: Entry) {
  const seconds = (entry.finished ?? Date.now() / 1000) - entry.created;
  return seconds < 60
    ? Math.max(0, Math.round(seconds)) + " s"
    : Math.floor(seconds / 60) + " min";
}
/** What a coding agent did. Follows the job while it is active. */
export function Activity({ id, active }: { id: number; active: boolean }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const res = await fetch("/api/v1/runs/" + id + "/activity", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw Error();
        setEntries(await res.json());
        setError(false);
      } catch {
        if (controller.signal.aborted) return;
        setError(true);
      }
      if (active) timer = window.setTimeout(load, 2000);
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, active]);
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
                  <code>
                    {entry.kind === "submit"
                      ? "Submit change"
                      : entry.title.split("\n")[0]}
                  </code>
                  {labels[entry.kind] && entry.kind !== "submit" && (
                    <span>{labels[entry.kind]}</span>
                  )}
                  <span className={entry.ok === false ? "acFailed" : undefined}>
                    {entry.finished == null
                      ? active
                        ? "Running · " + took(entry)
                        : "Stopped"
                      : (entry.ok ? "" : "Failed · ") + took(entry)}
                  </span>
                </summary>
                {(entry.kind === "submit" || entry.title.includes("\n")) && (
                  <pre>{entry.title}</pre>
                )}
                {entry.body && <pre>{entry.body}</pre>}
              </details>
            </li>
          ),
        )}
      </ol>
    </div>
  );
}

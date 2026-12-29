import { useEffect, useRef, useState } from "react";
import type { Run, Snapshot } from "./app";
import type { useWorkspace } from "./workspace";

export const missingLink =
  "This link does not match a project or run on this server.";

function visible(run: Run, me: Snapshot["me"], id: number, repo?: string) {
  return (
    run.id === id &&
    (!repo || run.repo === repo) &&
    (me.role === "admin" || (me.repos.includes(run.repo) && !run.assignment))
  );
}

export function useSelectedRun(
  { snapshot, latest, signal, reset, signOut }: ReturnType<typeof useWorkspace>,
  error: (message: string) => void,
) {
  // Details outside the recent window never contribute to lists or counts.
  const [detail, show] = useState<{ run: Run; cursor: number }>();
  const request = useRef<AbortController>(undefined);
  const recent =
    detail &&
    snapshot?.runs.find((r) =>
      visible(r, snapshot.me, detail.run.id, detail.run.repo),
    );
  async function lookup(base: Snapshot, id: number, repo?: string) {
    request.current?.abort();
    const reader = new AbortController();
    request.current = reader;
    const cancelled = () => reader.signal.aborted || signal.aborted;
    const query = repo ? "?repo=" + encodeURIComponent(repo) : "";
    try {
      const res = await fetch("/api/v1/runs/" + id + query, {
        cache: "no-store",
        signal: reader.signal,
      });
      if (cancelled()) return;
      if (res.status === 401) return signOut();
      if (res.status === 404) {
        show(undefined);
        error(missingLink);
        return;
      }
      if (!res.ok) throw Error();
      const device = res.headers.get("x-mergeyard-device");
      if (!device) throw Error();
      if (device !== base.me.device) return reset();
      const run: Run = await res.json();
      if (cancelled()) return;
      if (!visible(run, base.me, id, repo)) {
        show(undefined);
        error(missingLink);
        return;
      }
      show({ run, cursor: base.cursor });
    } catch {
      if (!cancelled()) {
        show(undefined);
        error("Could not verify the run link. Reconnect and try again.");
      }
    }
  }
  function select(id?: number, repo?: string) {
    request.current?.abort();
    show(undefined);
    const base = latest.current;
    if (!base || !id || signal.aborted) return;
    const run = base.runs.find((r) => r.id === id);
    if (!run) return void lookup(base, id, repo);
    if (!visible(run, base.me, id, repo)) return error(missingLink);
    show({ run, cursor: base.cursor });
  }
  useEffect(() => {
    if (!snapshot || !detail) return;
    if (recent) {
      request.current?.abort();
      // If the row falls out of the window, keep its last known state while
      // fetching the exact run, never the older state from when it was opened.
      if (recent !== detail.run) show({ run: recent, cursor: snapshot.cursor });
    } else if (detail.cursor !== snapshot.cursor)
      void lookup(snapshot, detail.run.id, detail.run.repo);
  }, [recent, detail, snapshot?.cursor]);
  useEffect(() => () => request.current?.abort(), []);
  return { current: recent ?? detail?.run, select };
}

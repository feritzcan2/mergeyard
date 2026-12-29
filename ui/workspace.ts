import { useEffect, useRef, useState } from "react";
import type { Snapshot } from "./app";
import { watch } from "./live";

/** The server lists this many of the newest runs, and at most `WIDEST`. */
const WINDOW = 200;
const WIDEST = 1000;

type Update = Pick<Snapshot, "cursor" | "me"> &
  Partial<Snapshot> & { reset?: true; runIds?: number[] };

// The server owns list order and membership, including pending approvals
// outside the 200 newest runs. A gap requires an authoritative snapshot.
function merge(base: Snapshot, update: Update): Snapshot | undefined {
  const { runIds, runs, reset, ...fields } = update;
  if (reset || fields.cursor < base.cursor) return;
  if (!runIds && !runs) return { ...base, ...fields };
  if (!runIds || !runs) return;
  const index = new Map(base.runs.map((r) => [r.id, r]));
  for (const run of runs) index.set(run.id, run);
  const ordered = [];
  for (const id of runIds) {
    const run = index.get(id);
    if (!run) return;
    ordered.push(run);
  }
  return { ...base, ...fields, runs: ordered };
}

function sameAccess(a: Snapshot["me"], b: Snapshot["me"]) {
  return (
    a.device === b.device &&
    a.role === b.role &&
    a.repos.join() === b.repos.join()
  );
}

export function useWorkspace(
  expired: boolean,
  restart: (expired: boolean) => void,
  error: (message: string) => void,
) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [signed, setSigned] = useState<boolean | undefined>(
    expired ? false : undefined,
  );
  const [connected, online] = useState(false);
  const [session] = useState(() => new AbortController());
  const latest = useRef<Snapshot>(undefined);
  const queue = useRef({ pending: false, last: Promise.resolve() });
  const channel = useRef<BroadcastChannel>(undefined);
  // An update fits only the snapshot of its own size.
  const size = useRef({ listed: WINDOW, wanted: WINDOW });

  function reset(signedOut = false) {
    if (session.signal.aborted) return;
    session.abort();
    restart(signedOut);
  }
  function signOut() {
    reset(true);
  }
  function changedSession() {
    channel.current?.postMessage("session");
  }
  async function get<T>(path: string): Promise<T | undefined> {
    const res = await fetch("/api/v1/" + path, {
      cache: "no-store",
      signal: session.signal,
    });
    if (res.status === 401) {
      if (latest.current) signOut();
      else setSigned(false);
      return;
    }
    if (!res.ok) throw Error("Could not load this workspace.");
    return await res.json();
  }
  async function load() {
    queue.current.pending = false;
    if (session.signal.aborted) return;
    const base = latest.current;
    const runs = size.current.wanted;
    const more = runs === WINDOW ? "" : "runs=" + runs;
    let next: Snapshot | undefined;
    if (base && runs === size.current.listed) {
      const change = await get<Update>(
        "updates?since=" + base.cursor + (more && "&" + more),
      );
      if (!change || session.signal.aborted) return;
      if (!sameAccess(base.me, change.me)) return reset();
      next = merge(base, change);
    }
    next ??= await get<Snapshot>("snapshot" + (more && "?" + more));
    if (!next || session.signal.aborted) return;
    if (base && !sameAccess(base.me, next.me)) return reset();
    latest.current = next;
    size.current.listed = runs;
    setSnapshot(next);
    setSigned(true);
  }
  // Serialize reads against the last committed cursor. An event or completed
  // mutation during a read schedules one more pass, even if that read fails.
  function refresh() {
    const work = queue.current;
    if (!work.pending) {
      work.pending = true;
      work.last = work.last.catch(() => {}).then(load);
    }
    return work.last;
  }
  function older() {
    size.current.wanted = Math.min(size.current.listed + WINDOW, WIDEST);
    return refresh();
  }

  useEffect(() => {
    if (typeof BroadcastChannel === "function") {
      channel.current = new BroadcastChannel("mergeyard-session");
      channel.current.onmessage = () => reset();
    }
    if (!expired)
      Promise.resolve(window.mergeyardReady)
        .then(refresh)
        .catch(() => {
          if (!session.signal.aborted)
            error("Service unavailable. Reopen MergeYard.");
        });
    return () => {
      session.abort();
      channel.current?.close();
    };
  }, []);
  useEffect(() => {
    if (signed) return watch(refresh, online);
  }, [signed]);
  return {
    snapshot,
    latest,
    signed,
    connected,
    online,
    refresh,
    /** How many runs the list can hold now. Fewer means that it has them all. */
    listed: size.current.listed,
    /** Lists older runs too. Missing once the server lists no more. */
    older: size.current.listed < WIDEST ? older : undefined,
    signal: session.signal,
    signOut,
    reset,
    changedSession,
  };
}

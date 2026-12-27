// Tabs share only invalidation notices. Each snapshot uses the current session.
export function watch(
  refresh: () => Promise<void>,
  online: (connected: boolean) => void,
) {
  let closed = false;
  const sync = () =>
    refresh()
      .then(() => {
        if (!closed) online(true);
      })
      .catch(() => {
        if (!closed) online(false);
      });
  const visible = () => {
    if (!document.hidden) void sync();
  };
  document.addEventListener("visibilitychange", visible);
  const controller = new AbortController();
  let interval: number | undefined;
  const poll = (tick: () => void = sync) => {
    if (!closed && interval === undefined)
      interval = window.setInterval(tick, 3000);
  };
  const channel =
    typeof BroadcastChannel === "function"
      ? new BroadcastChannel("mergeyard-events")
      : null;
  if (channel && navigator.locks) {
    channel.onmessage = (event) => {
      if (closed) return;
      if (event.data === "offline") {
        online(false);
        void sync();
      } else if (event.data === "refresh") void sync();
    };
    void sync();
    void navigator.locks
      .request("mergeyard-stream", { signal: controller.signal }, async () => {
        if (closed) return;
        const stream = new EventSource("/api/v1/events");
        const notify = () => {
          if (closed) return;
          channel.postMessage("refresh");
          void sync();
        };
        stream.onopen = () => {
          if (!closed) online(true);
        };
        stream.onmessage = notify;
        stream.onerror = () => {
          if (closed) return;
          online(false);
          channel.postMessage("offline");
          void sync();
          // A closed stream still owns the tab lock. Its fallback must wake
          // the other tabs just as an event would.
          if (stream.readyState === EventSource.CLOSED) poll(notify);
        };
        await new Promise<void>((resolve) =>
          controller.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        stream.close();
      })
      .catch(() => poll());
  } else {
    void sync();
    poll();
  }
  return () => {
    closed = true;
    controller.abort();
    channel?.close();
    clearInterval(interval);
    document.removeEventListener("visibilitychange", visible);
  };
}

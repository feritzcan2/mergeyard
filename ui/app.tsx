import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
declare global {
  interface Window {
    mergeyardReady?: Promise<void>;
  }
}
type Run = {
  cpu: number | null;
  memory: number | null;
  setup: number | null;
  automatic: number;
  delivery: string | null;
  id: number;
  repo: string;
  number: number;
  state: string;
  created: number;
  title: string | null;
  result: string | null;
  sha: string | null;
};
type Problem = {
  setup: number | null;
  automatic: number;
  delivery: string | null;
  repo: string;
  number: number;
  code: string;
  detail: string;
  hits: number;
  run: number;
};
type Snapshot = {
  cursor: number;
  runs: Run[];
  projects: {
    repo: string;
    enabled: number;
    publish: number;
    error: string | null;
    seeded: number;
    runner: string | null;
    slots: number;
    peak: number | null;
    docker: boolean;
  }[];
  problems: Problem[];
};
const names = ["Runs", "Problems", "Projects"] as const;
const paths = [
  "M4 5h16M4 12h16M4 19h16",
  "M12 3 2 20h20L12 3ZM12 10v4m0 3v.2",
  "M3 19V5h7l2 3h9v11z",
  "M12 5v14M5 12h14",
  "m9 6 6 6-6 6",
  "M5 6l14 12M5 18 19 6",
  "M4 6v5h5M4 11a8 8 0 1 1 1 6",
];
function Icon({ n }: { n: number }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[n]} />
    </svg>
  );
}
function Brand() {
  return (
    <strong>
      <b>M</b>MergeYard
    </strong>
  );
}
function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [signed, setSigned] = useState<boolean>();
  const [page, setPage] = useState(0);
  const [selected, select] = useState<number>();
  const [show, open] = useState(false);
  const [repo, setRepo] = useState("");
  const [number, setNumber] = useState("");
  const [busy, wait] = useState(false);
  const [connected, online] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [filter, setFilter] = useState("");
  const [code, setCode] = useState("");
  async function refresh() {
    const res = await fetch("/api/v1/snapshot");
    if (res.status === 401) {
      setSigned(false);
      setSnapshot(undefined);
      return;
    }
    if (!res.ok) throw Error("Could not load this workspace.");
    const next: Snapshot = await res.json();
    setSnapshot((old) => (old && old.cursor > next.cursor ? old : next));
    setSigned(true);
  }
  async function send(path: string, body: unknown, done: (value: any) => void) {
    if (busy) return;
    wait(true);
    setError("");
    try {
      const res = await fetch("/api/v1/" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        setSigned(false);
        throw Error("Use a new pairing code to connect.");
      }
      if (!res.ok)
        throw Error(
          res.status === 409
            ? "This request has changed. Check its current status."
            : "Could not save this request. Check the details and try again.",
        );
      done(res.status === 204 ? null : await res.json());
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    Promise.resolve(window.mergeyardReady)
      .then(refresh)
      .catch(() => setError("Service unavailable. Reopen MergeYard."));
  }, []);
  useEffect(() => {
    if (!signed) return;
    const stream = new EventSource("/api/v1/events");
    stream.onopen = () => online(true);
    stream.onmessage = () => refresh().catch(() => online(false));
    stream.onerror = () => {
      online(false);
      refresh().catch(() => {});
    };
    return () => stream.close();
  }, [signed]);
  const note = error && <p role="alert">{error}</p>;
  if (!signed || !snapshot)
    return (
      <section className="center">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send("pair", { code: code.trim() }, () => setCode(""));
          }}
        >
          <Brand />
          {signed === false ? (
            <>
              <h1>Connect to your server</h1>
              <p>
                Enter a one-time code from <code>mergeyard pair</code>.
              </p>
              <input
                aria-label="Pairing code"
                type="password"
                autoComplete="off"
                placeholder="Pairing code"
                value={code}
                required
                onChange={(e) => setCode(e.target.value)}
              />
              <button className="primary" disabled={busy}>
                Connect
              </button>
            </>
          ) : (
            <p>Connecting to the local service…</p>
          )}
          {note}
          <button type="button" onClick={() => location.reload()}>
            Reconnect
          </button>
        </form>
      </section>
    );
  const { runs, projects, problems } = snapshot;
  const current = runs.find((r) => r.id === selected);
  const go = (n: number) => {
    setPage(n);
    select(undefined);
    setError("");
  };
  function command(
    repo: string,
    number: number,
    setup: boolean,
    docker = false,
  ) {
    if (
      !confirm(
        setup
          ? "Create a dedicated Ubuntu VM with 4 CPUs, 8 GiB RAM and 64 GiB disk? This installs Git, Docker, Compose and .NET 10.0.302 as root inside the VM."
          : docker
            ? "Give this trusted test exclusive Docker access? Docker grants control of the entire project VM, including persistent tools and network access. Only continue for trusted commits."
            : "Run this trusted PR’s .NET build and tests with network access in the project VM? Only use code you trust.",
      )
    )
      return;
    send(
      "commands",
      { repo, number, key: crypto.randomUUID(), setup, docker, approve: true },
      ({ id }) => {
        go(0);
        setFilter("");
        select(id);
      },
    );
  }
  function start(project = "", pr = "") {
    setRepo(project);
    setNumber(pr);
    setKey(crypto.randomUUID());
    open(true);
    setError("");
  }
  const list = runs.filter((r) => !filter || r.repo === filter);
  const launch = (
    <button className="primary" onClick={() => start(filter)}>
      <Icon n={3} />
      Run trial
    </button>
  );
  return (
    <div className="layout">
      <aside>
        <Brand />
        <span className="caption">Workspace</span>
        {names.map((label, i) => (
          <button
            key={i}
            className={page === i ? "active" : ""}
            onClick={() => go(i)}
          >
            <Icon n={i} />
            {label}
            {i === 1 && problems.length > 0 && <em>{problems.length}</em>}
          </button>
        ))}
        <footer>
          <span>
            <i className={connected ? "Done" : ""} />
            {connected ? "Connected" : "Reconnecting"}
          </span>
          <button onClick={() => send("logout", {}, () => setSigned(false))}>
            Sign out
          </button>
        </footer>
      </aside>
      <section className="body">
        <header>
          <h2>{names[page]}</h2>
          {launch}
        </header>
        {!show && note}
        {page === 0 && (
          <>
            {runs.length > 0 && (
              <div className="bar">
                <select
                  aria-label="Project"
                  value={filter}
                  onChange={(e) => {
                    setFilter(e.target.value);
                    select(undefined);
                  }}
                >
                  <option value="">All projects</option>
                  {projects.map((p) => (
                    <option key={p.repo}>{p.repo}</option>
                  ))}
                </select>
                <small>{list.length} recent runs</small>
              </div>
            )}
            {!list.length && (
              <div className="empty">
                <Icon n={0} />
                <h1>Review a pull request</h1>
                <p>
                  Start a read-only trial. Results stay here and won’t be posted
                  to GitHub.
                </p>
                {launch}
              </div>
            )}
            {list.map((r) => (
              <button
                className={"row " + (current?.id === r.id ? "active" : "")}
                key={r.id}
                onClick={() => select(r.id)}
              >
                <i className={r.state} />
                <div>
                  <h3>{r.title || r.repo + " #" + r.number}</h3>
                  <small>
                    {r.repo} {r.number > 0 ? "#" + r.number : ""} ·{" "}
                    {r.setup === null
                      ? "PR review"
                      : r.setup
                        ? "Setup"
                        : "Unit tests"}{" "}
                    ·{" "}
                    {r.setup !== null
                      ? "Runner"
                      : r.automatic
                        ? r.delivery || "Auto"
                        : "Trial"}
                  </small>
                </div>
                <span className={r.state}>{r.state}</span>
                <time>{new Date(r.created * 1000).toLocaleString()}</time>
                <Icon n={4} />
              </button>
            ))}
          </>
        )}
        {page === 1 &&
          (problems.length ? (
            problems.map((p) => (
              <article key={p.repo + p.code}>
                <div>
                  <h3>
                    {p.repo} · {p.code}
                  </h3>
                  <p>{p.detail}</p>
                  <small>
                    PR #{p.number} · {p.hits} occurrence
                    {p.hits === 1 ? "" : "s"}
                  </small>
                </div>
                {p.setup !== null ? (
                  <button onClick={() => command(p.repo, p.number, !!p.setup)}>
                    Retry {p.setup ? "setup" : "tests"}
                  </button>
                ) : p.automatic ? (
                  <>
                    {p.delivery === "Uncertain" && (
                      <button
                        onClick={() =>
                          send(
                            "runs/" + p.run + "/decision",
                            { decision: "delivered" },
                            () => {},
                          )
                        }
                      >
                        Mark delivered
                      </button>
                    )}
                    <button
                      onClick={() => {
                        if (
                          confirm(
                            "Check the PR first. Retry this automatic run with its publishing permissions?",
                          )
                        )
                          send(
                            "runs/" + p.run + "/decision",
                            { decision: p.delivery ? "retry" : "resume" },
                            () => {},
                          );
                      }}
                    >
                      Retry automatic run
                    </button>
                  </>
                ) : (
                  <button onClick={() => start(p.repo, String(p.number))}>
                    <Icon n={6} />
                    Retry trial
                  </button>
                )}
              </article>
            ))
          ) : (
            <div className="empty">
              <h1>No open problems</h1>
              <p>
                Blocked runs will appear here with a reason and a next step.
              </p>
            </div>
          ))}
        {page === 2 &&
          (projects.length ? (
            projects.map((p) => (
              <article key={p.repo}>
                <div>
                  <h3>{p.repo}</h3>
                  <small>
                    {p.error ||
                      (p.enabled
                        ? p.seeded
                          ? "Watching new same-repository commits"
                          : "Recording existing pull requests…"
                        : "Manual trials only")}
                  </small>
                </div>
                {p.runner && (
                  <select
                    aria-label={"Parallel jobs for " + p.repo}
                    value={p.slots}
                    onChange={(e) =>
                      send(
                        "limit",
                        { repo: p.repo, max: Number(e.target.value) },
                        () => {},
                      )
                    }
                  >
                    <option value="3">Auto · up to 3</option>
                    <option value="2">Up to 2</option>
                    <option value="1">One at a time</option>
                  </select>
                )}
                <button
                  disabled={busy || p.runner === "Busy"}
                  onClick={() => command(p.repo, 0, true)}
                >
                  {p.runner ? "Runner · " + p.runner : "Create runner"}
                </button>
                <select
                  aria-label={"Automation for " + p.repo}
                  value={p.publish ? "publish" : p.enabled ? "watch" : "off"}
                  onChange={(event) => {
                    const mode = event.target.value;
                    if (
                      mode !== "off" &&
                      !confirm(
                        "Send future PR diffs to your configured model? " +
                          (mode === "publish"
                            ? "Reviews will be posted publicly on the PR."
                            : "Results stay on this server."),
                      )
                    )
                      return;
                    send(
                      "policy",
                      {
                        repo: p.repo,
                        watch: mode !== "off",
                        publish: mode === "publish",
                      },
                      () => {},
                    );
                  }}
                >
                  <option value="off">Manual</option>
                  <option value="watch">Auto review</option>
                  <option value="publish">Auto review + publish</option>
                </select>
                <button
                  onClick={() => {
                    go(0);
                    setFilter(p.repo);
                  }}
                >
                  View runs
                  <Icon n={4} />
                </button>
              </article>
            ))
          ) : (
            <div className="empty">
              <h1>No projects yet</h1>
              <p>A repository is added when you start a trial.</p>
              {launch}
            </div>
          ))}
      </section>
      {current && (
        <section className="drawer">
          <header>
            <h2>Run #{current.id}</h2>
            <button aria-label="Close" onClick={() => select(undefined)}>
              <Icon n={5} />
            </button>
          </header>
          <article>
            <div>
              <h3>{current.title || "PR review"}</h3>
              <p>
                {current.repo} #{current.number} · {current.sha?.slice(0, 8)}
              </p>
              <span className={current.state}>{current.state}</span>
              {current.number > 0 &&
                projects.some(
                  (p) =>
                    p.repo === current.repo &&
                    ["Stopped", "Ready", "Busy"].includes(p.runner || ""),
                ) && (
                  <button
                    disabled={busy}
                    onClick={() => command(current.repo, current.number, false)}
                  >
                    Run .NET tests
                  </button>
                )}
              {current.memory && (
                <p>
                  {current.cpu} vCPU · {current.memory} MiB reserved
                </p>
              )}
              {current.number > 0 &&
                projects.some(
                  (p) => p.repo === current.repo && p.docker && p.runner,
                ) && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      command(current.repo, current.number, false, true)
                    }
                  >
                    Run with Docker
                  </button>
                )}
              <pre>{current.result || "Waiting for the review…"}</pre>
              {["Preparing", "Reviewing", "Queued"].includes(current.state) ? (
                <button
                  onClick={() =>
                    send("runs/" + current.id + "/cancel", {}, () => {})
                  }
                >
                  Cancel
                </button>
              ) : (
                <button
                  onClick={() =>
                    current.setup !== null
                      ? command(current.repo, current.number, !!current.setup)
                      : start(current.repo, String(current.number))
                  }
                >
                  {current.setup !== null ? "Run again" : "Run review trial"}
                </button>
              )}
            </div>
          </article>
        </section>
      )}
      {show && (
        <div className="center modal">
          <form
            role="dialog"
            aria-label="Run trial"
            onSubmit={(e) => {
              e.preventDefault();
              send(
                "trials",
                { repo: repo.trim(), number: Number(number), key },
                ({ id }) => {
                  open(false);
                  setFilter("");
                  go(0);
                  select(id);
                },
              );
            }}
          >
            <h1>Run trial</h1>
            <p>
              Send the pull request diff to your configured model for a
              read-only review. No comments will be published.
            </p>
            <label>
              GitHub repository
              <input
                autoFocus
                required
                pattern="[a-zA-Z0-9._\-]+/[a-zA-Z0-9._\-]+"
                placeholder="owner/repository"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
              />
            </label>
            <label>
              Pull request number
              <input
                required
                type="number"
                min="1"
                placeholder="808"
                value={number}
                onChange={(e) => setNumber(e.target.value)}
              />
            </label>
            {note}
            <div className="buttons">
              <button type="button" onClick={() => open(false)}>
                Cancel
              </button>
              <button disabled={busy} className="primary">
                Start review
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);

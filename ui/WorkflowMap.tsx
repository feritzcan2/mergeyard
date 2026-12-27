import { useId, useState, type ReactNode } from "react";
import type { Graph, Step } from "./Workflow";
import { executions, type RunLink } from "./RunChain";
import { describeAgentModel } from "./ModelChoice";
import "./workflow-map.css";

export function mergeTriggers(graph: Graph) {
  const merged = graph.merged;
  return Array.isArray(merged) ? merged : merged ? [merged] : [];
}

export type MapRun = RunLink & {
  answer: number | null;
  automatic: number;
  label?: string | null;
  state: string;
};
type Props = {
  graph: Graph;
  subflow?: string;
  version: number;
  runs: MapRun[];
  denied: (step: Step) => string;
  detail: (
    step: Step,
    latest: MapRun | undefined,
    trigger: string,
    join?: string,
  ) => ReactNode;
  selectRun: (id: number) => void;
};
const descriptions = {
  command: "Custom script",
  dotnet: ".NET tests",
  approval: "Human approval",
  condition: "Condition",
  parallel: "Parallel",
  wait: "Wait",
  notify: "Slack message",
  proposal: "Open draft PR",
  deployment: "GitHub deployment",
  newrelic: "New Relic",
};

const paths = {
  slack: "M10 3 8 21M16 3l-2 18M4 8.5h17M3 15.5h17",
  open: "M6 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM6 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm14 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM4 6v10M18 16V9a5 5 0 0 0-5-5h-2m3-3-3 3 3 3",
  merge:
    "M7 6a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5Zm0 16a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5ZM7 6v11m10-7a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5ZM17 10c0 5-10 3-10 7",
  bot: "M12 3v4m-1-4h2M4 10a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM2 12v3m20-3v3M9 12v2m6-2v2",
  box: "m12 2 9 5v10l-9 5-9-5V7Zm-9 5 9 5 9-5m-9 5v10",
  command: "m5 7 5 5-5 5m8-1h6",
  wait: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6v6l4 2",
  approval: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21c0-8 16-8 16 0",
  notify: "M3 4h18v13H9l-6 4Zm5 5h8m-8 4h5",
  condition: "M12 2 22 12 12 22 2 12ZM9 12l2 2 4-4",
  parallel:
    "M3 12h18M8 12V6q0-2 2-2h11M8 12v6q0 2 2 2h11m-3-3 3 3-3 3m0-14 3 3-3 3m0-14 3 3-3 3",
  check: "M2 12h5l4-8 4 16 3-8h4",
  retry: "M20 5v5h-5m5 0a8 8 0 1 0-1 7",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function Owner({ step: s, color }: { step: Step; color: number }) {
  const kind = s.agent;
  const command = kind === "command" || kind === "dotnet";
  const ai = kind === "read" || kind === "write";
  const icon = ai
    ? "bot"
    : command
      ? "command"
      : kind === "proposal"
        ? "open"
        : kind === "deployment" || kind === "newrelic"
          ? "check"
          : kind;
  const label = ai
    ? s.identity?.name || "No agent"
    : kind === "wait"
      ? "Wait " + s.delayMinutes + " min"
      : s.condition
        ? (s.condition.mode === "all" ? "Match all" : "Match any") +
          " · " +
          s.condition.rules.length +
          (s.condition.rules.length === 1 ? " rule" : " rules")
        : s.pushToBranch
          ? "Push to PR branch"
          : descriptions[kind];
  return (
    <>
      <span className="line-who">
        <i className={"face face-" + color}>
          <Icon name={icon} />
        </i>
        <span>{label}</span>
        {ai && s.identity && (
          <i
            className="program-mark"
            title={describeAgentModel(s.identity.config)}
            role="img"
            aria-label={describeAgentModel(s.identity.config)}
          >
            {s.identity.config.provider === "codex" ? (
              <Icon name="command" />
            ) : s.identity.config.provider === "claude" ? (
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                stroke="#d87e58"
                strokeWidth="2.45"
                strokeLinecap="round"
              >
                <path d="M2.5 10 21 15M4 6l15 12M9 3l6 18m0-18L9 21M20 6 3.5 17M21 10 3 14" />
              </svg>
            ) : (
              <Icon name="box" />
            )}
          </i>
        )}
      </span>
      {(ai || command || icon === "check") && (
        <span className="line-tools">
          {command ? (
            <i className="command">
              <Icon name="box" /> Run Commands
            </i>
          ) : kind === "write" ? (
            <i
              className="write"
              title="Runs in the project VM. Pushes nothing."
            >
              Write
            </i>
          ) : (
            <i className="read">Read</i>
          )}
        </span>
      )}
    </>
  );
}

const running = (r: MapRun) =>
  ["Preparing", "Reviewing", "Sending"].includes(r.state);
const asks = (r: MapRun) =>
  r.state === "Trial ready" || r.state === "Awaiting approval";
const blocked = (r: MapRun) =>
  ["Blocked", "Interrupted", "Uncertain", "Failed"].includes(r.state);
type Attempt = MapRun & { attempt: number };
function Activity({
  runs,
  problem,
  step,
  retries,
}: {
  runs: Attempt[];
  problem: string;
  step: Step;
  retries: Attempt[];
}) {
  const active = runs.filter(running);
  const retrying = retries.filter(
    (r) =>
      (running(r) || r.state === "Queued") &&
      runs.some((pr) => pr.id === r.parent && pr.answer === 0),
  );
  const no = runs.filter((r) => r.answer === 0).length - retrying.length;
  const counts = [
    [runs.filter((r) => r.answer === 1).length, "passed", "ok"],
    [
      step.agent === "parallel"
        ? runs.filter((r) => r.state === "Done").length
        : 0,
      "joined",
      "ok",
    ],
    [retrying.length, "retrying", "live"],
    [active.length, step.agent === "read" ? "checking" : "running", "live"],
    [runs.filter((r) => r.state === "Queued").length, "queued", ""],
    [runs.filter((r) => r.state === "Waiting").length, "waiting", ""],
    [runs.filter(asks).length, "need review", "waiting"],
    [runs.filter(blocked).length, "blocked", "bad"],
  ] as const;
  return (
    <>
      {problem && <span className="line-issue">Needs attention</span>}
      {counts.some(([n]) => n > 0) && (
        <span className="line-counts">
          {counts.map(
            ([n, word, style]) =>
              n > 0 && (
                <span key={word} className={style}>
                  {n}{" "}
                  {n === 1 && word === "need review" ? "needs review" : word}
                </span>
              ),
          )}
        </span>
      )}
      {no > 0 && (
        <span className="line-later">
          {step.retry && <Icon name="retry" />}
          {no} answered No
        </span>
      )}
      {active.length > 0 && (
        <span className="line-live">
          <i className="live-dot" />
          {active
            .slice(0, 3)
            .map(
              (r) =>
                (step.agent === "read" ? "Reviewing " : "") +
                "PR #" +
                r.number +
                (r.attempt > 1 ? " · Attempt " + r.attempt : ""),
            )
            .join(", ")}
          {active.length > 3 ? " +" + (active.length - 3) : ""}
        </span>
      )}
    </>
  );
}

// Runs arrive newest first. Follow the most recent execution for each PR.
// A repeated step updates its attempt count, not the number of changes.
function recent(runs: MapRun[], version: number, branch?: string) {
  const included = runs.filter(
    (r) =>
      r.automatic &&
      r.version === version &&
      r.step &&
      (r.merged ?? undefined) === branch,
  );
  const groups = executions(included);
  const seen = new Set<number>();
  const byStep = new Map<string, Attempt[]>();
  for (const latest of included) {
    if (seen.has(latest.number)) continue;
    seen.add(latest.number);
    if (latest.state === "Superseded") continue;
    const attempts = new Map<string, Attempt>();
    for (const run of groups.get(latest.id) ?? []) {
      if (!run.step) continue;
      const attempt = (attempts.get(run.step)?.attempt ?? 0) + 1;
      attempts.set(run.step, { ...run, attempt });
    }
    for (const [id, run] of attempts) {
      const group = byStep.get(id) ?? [];
      group.push(run);
      byStep.set(id, group);
    }
  }
  return byStep;
}
type Path = "yes" | "no" | "next" | "start" | "join";
export function way(route: Path, ...leads: ReactNode[]) {
  return (
    <li className="line-way" data-route={route}>
      {(route === "yes" || route === "no") && (
        <span className="line-word">{route === "yes" ? "Yes" : "No"}</span>
      )}
      <ul className="line-leads" role="list">
        {leads}
      </ul>
    </li>
  );
}

export function WorkflowMap({
  graph,
  subflow,
  version,
  runs,
  denied,
  detail,
  selectRun,
}: Props) {
  const mapId = useId();
  const earlier = runs.filter(
    (r) =>
      r.automatic &&
      r.version !== null &&
      r.version < version &&
      (running(r) ||
        asks(r) ||
        blocked(r) ||
        r.state === "Queued" ||
        r.state === "Waiting"),
  );
  const [selection, select] = useState<{ entry: string; id: string }>();
  const byId = new Map(graph.steps.map((step) => [step.id, step]));
  const actors = [...new Set(graph.steps.map((s) => s.actor).filter(Boolean))];

  function group(entry: string, branch?: string) {
    const lane = branch ? "merge-" + encodeURIComponent(branch) : "pr";
    const picked =
      selection?.entry === lane ? byId.get(selection.id) : undefined;
    const activity = recent(runs, version, branch);
    const seen = new Set<string>();
    let selectedJoin: string | undefined;
    const choose = (id: string) => select({ entry: lane, id });
    const cardId = (id: string) => mapId + "-card-" + lane + "-" + id;
    function follow(id: string) {
      choose(id);
      const ref = document.getElementById(cardId(id));
      ref?.focus({ preventScroll: true });
      ref?.scrollIntoView({ block: "nearest", inline: "center" });
    }
    const label = subflow
      ? "Subflow map · " + subflow
      : branch
        ? "Merged to " + branch
        : "Pull request opened";
    const end = subflow ? "Exit" : "End";
    // Expand a shared destination once per trigger. Further edges are links,
    // including the return from a retry, so the graph stays bounded.
    function lead(
      id: string | null,
      {
        join,
        source,
        after,
        fork,
      }: { join?: string; source?: Step; after?: number; fork?: Step } = {},
    ): ReactNode {
      const s = id ? byId.get(id) : undefined;
      const key = (after ? "after:" : "to:") + id;
      const retry = source?.retry;
      // Both an explicit edge to the join and an implicit end contribute to
      // the same connector. Only the fork draws the destination card.
      if (join && (!id || id === join)) {
        return (
          <li
            key={key}
            className="line-lead line-return"
            aria-label={"Join " + (byId.get(join)?.name ?? join)}
          />
        );
      }
      const recap = after && (
        <span className="line-after">
          After {after} {after === 1 ? "retry" : "retries"}
        </span>
      );
      if (!s || seen.has(s.id)) {
        return (
          <li key={key} className="line-lead">
            <span className="line-tip" />
            <div className="line-main">
              {recap}
              {s ? (
                <button
                  type="button"
                  className="line-exit retry"
                  onClick={() => follow(s.id)}
                >
                  Go to {s.name}
                </button>
              ) : (
                <span className="line-exit">
                  {id ? "Step unavailable · " + id : end}
                </span>
              )}
            </div>
          </li>
        );
      }
      seen.add(s.id);
      const index = graph.steps.indexOf(s);
      const runs = activity.get(s.id) ?? [];
      const problem = denied(s);
      const active = runs.some(running);
      const state =
        problem || runs.some(blocked)
          ? "error"
          : runs.some(asks)
            ? "asks"
            : active
              ? "live"
              : "";
      const selected = picked === s;
      if (selected) selectedJoin = join;
      const localEntry = subflow && s.id === entry;
      const parallel = s.agent === "parallel";
      const outputs = Object.keys(s.outputs ?? {}).join(", ");
      const terminal =
        s.agent === "notify" || s.agent === "proposal" || s.agent === "wait";
      const loops = source && retry && s.yes === source.id && !s.no && !s.retry;
      const returns =
        join &&
        (!s.yes || s.yes === join) &&
        !s.retry &&
        (terminal || !s.no || s.no === join);
      const yes =
        !parallel &&
        !loops &&
        (s.yes || join) &&
        way(
          returns || s.agent === "wait" ? "next" : "yes",
          lead(s.yes, { join }),
        );
      const no =
        !parallel &&
        !returns &&
        !terminal &&
        (!loops || join) &&
        (s.retry
          ? way(
              "no",
              lead(s.retry.target, { join, source: s }),
              (s.no || join) && lead(s.no, { join, after: s.retry.limit }),
            )
          : way("no", lead(s.no, { join })));
      return (
        <li
          key={key}
          style={localEntry ? { paddingLeft: 0 } : undefined}
          className={
            "line-lead" + (active ? " is-live" : "") + (retry ? " detour" : "")
          }
        >
          {!localEntry && <span className="line-tip" aria-hidden="true" />}
          <div className="line-main">
            <button
              type="button"
              className={"line-card " + state + (selected ? " selected" : "")}
              aria-label={"Step " + (index + 1) + ": " + s.name}
              id={cardId(s.id)}
              aria-expanded={selected}
              aria-describedby={mapId + "-info-" + lane + "-" + s.id}
              onClick={() => (selected ? select(undefined) : choose(s.id))}
            >
              <span className="line-title">{s.name}</span>
              <span
                className="line-content"
                id={mapId + "-info-" + lane + "-" + s.id}
              >
                {recap}
                {s.subflow && (
                  <span className="line-subflow">
                    {s.id === s.subflow.instance
                      ? "↳ " + s.subflow.name + " · v" + s.subflow.version
                      : s.subflow.name}
                  </span>
                )}
                {fork && (
                  <span className="line-join">
                    Join · All {fork.branches?.length} branches
                  </span>
                )}
                <Owner
                  step={s}
                  color={
                    s.actor
                      ? [5, 4, 0, 2, 1, 3][actors.indexOf(s.actor) % 6]
                      : ["command", "dotnet"].includes(s.agent)
                        ? 4
                        : 0
                  }
                />
                {parallel && (
                  <span className="line-join">
                    {s.branches?.length} branches
                  </span>
                )}
                {outputs && (
                  <span className="line-outputs" title={outputs}>
                    Outputs · {outputs}
                  </span>
                )}
                {s.retry && (
                  <span className="line-retry">
                    No → {byId.get(s.retry.target)?.name || s.retry.target} ×
                    {s.retry.limit}, then{" "}
                    {s.no
                      ? byId.get(s.no)?.name || s.no
                      : join
                        ? byId.get(join)?.name || join
                        : end}
                  </span>
                )}
                {loops && (
                  <span className="line-retry">
                    {s.agent === "wait" ? "Next" : "On Yes"}, return to “
                    {source.name}”
                  </span>
                )}
                <Activity
                  runs={runs}
                  step={s}
                  retries={(s.retry && activity.get(s.retry.target)) || []}
                  problem={problem}
                />
              </span>
            </button>
            {!parallel &&
              !join &&
              ((loops && !terminal) ||
                (!s.yes && (!terminal || s.agent === "wait"))) && (
                <div className="line-outcomes">
                  <span className={"line-end" + (loops ? " negative" : "")}>
                    {loops
                      ? "No · " + end
                      : s.agent === "wait"
                        ? end
                        : "Yes · " + end}
                  </span>
                </div>
              )}
          </div>
          {parallel && (
            <>
              <ul
                className="line-ways line-branches"
                role="list"
                aria-label="Parallel branches"
              >
                {s.branches?.map((id) => (
                  <li key={id} className="line-way" data-route="branch">
                    <ul className="line-leads" role="list">
                      {lead(id, { join: s.join })}
                    </ul>
                  </li>
                ))}
              </ul>
              <ul className="line-ways" role="list">
                {way("join", lead(s.join ?? null, { join, fork: s }))}
              </ul>
            </>
          )}
          {(yes || no) && (
            <ul className="line-ways" role="list">
              {yes}
              {no}
            </ul>
          )}
        </li>
      );
    }
    const tree = lead(entry);
    const rows = Array.from(seen).flatMap((id) => activity.get(id) ?? []);
    const live = rows.filter(running).length;
    const changes = new Set(rows.map((r) => r.number)).size;
    return (
      <details key={lane} className="workflow-group" open>
        <summary>
          <span>
            {subflow ? "Entry · " + (byId.get(entry)?.name ?? entry) : label}
          </span>
          <span>
            {seen.size} {seen.size === 1 ? "step" : "steps"}
          </span>
          {live > 0 && <span className="live">{live} running</span>}
        </summary>
        <div
          className="line-scroll"
          role="region"
          aria-label={label}
          tabIndex={0}
        >
          <div className={"line" + (branch ? "" : " opens")}>
            {!subflow && (
              <div className="line-event">
                <h3>
                  <Icon name={branch ? "merge" : "open"} />
                  {branch ? label : "PR opened"}
                </h3>
                {!branch && <p>or updated</p>}
                <p title="Unique pull requests in recent workflow runs">
                  {changes} {changes === 1 ? "change" : "changes"}
                </p>
              </div>
            )}
            <ul className="line-ways" role="list">
              {subflow ? tree : way("start", tree)}
            </ul>
          </div>
        </div>
        {picked &&
          seen.has(picked.id) &&
          detail(
            picked,
            activity.get(picked.id)?.[0],
            branch ? "Merged into " + branch : label,
            selectedJoin,
          )}
      </details>
    );
  }
  return (
    <div
      className="wfMap"
      style={subflow ? { containerType: "inline-size" } : undefined}
    >
      {earlier.length > 0 && (
        <details className="wfEarlier">
          <summary>
            {earlier.length} active {earlier.length === 1 ? "run" : "runs"} from
            earlier workflow versions
          </summary>
          {earlier.map((r) => (
            <button type="button" key={r.id} onClick={() => selectRun(r.id)}>
              Run #{r.id} · v{r.version} · PR #{r.number} · {r.label || r.step}{" "}
              · {r.state}
            </button>
          ))}
        </details>
      )}
      {graph.entry && group(graph.entry)}
      {!subflow && mergeTriggers(graph).map((m) => group(m.entry, m.branch))}
    </div>
  );
}

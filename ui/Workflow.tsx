import { draftPaths, type ProjectAccess } from "./DraftPolicy";
import { AgentEditor, config, type AgentProps } from "./Agents";
import { useEffect, useRef, useState } from "react";
import "./workflow.css";
export type Profile = {
  canUndo?: number;
  name: string;
  version: number;
  body: string;
};
export type Step = {
  inputs?: string[];
  actor?: string;
  identity?: unknown;
  origin?: { name: string; version: number; linked?: boolean };
  id: string;
  name: string;
  agent:
    | "read"
    | "dotnet"
    | "approval"
    | "wait"
    | "command"
    | "write"
    | "notify"
    | "proposal"
    | "deployment"
    | "newrelic";
  delayMinutes?: number;
  check?: {
    interval: number;
    timeout: number;
    account: number;
    region: string;
  };
  path?: string;
  instructions: string;
  criteria?: string;
  project: string;
  publish: boolean;
  exclusive?: boolean;
  yes: string | null;
  no: string | null;
  retry?: { target: string; limit: number };
};
type Graph = {
  merged?: { entry: string; branch: string };
  entry: string;
  steps: Step[];
};
type Props = AgentProps & {
  project: ProjectAccess & {
    repo: string;
    enabled: number;
    workflow: number;
    graph: string | null;
  };
  runs: {
    id: number;
    step: string | null;
    answer: number | null;
    state: string;
    version: number | null;
  }[];
  busy: boolean;
  save: (graph: Graph, done: () => void) => void;
  select: (id: number) => void;
  settings: () => void;
  trial: (s: Step) => void;
  helper: (s: Step) => void;
  profiles: Profile[];
  saveProfile: (s: Step) => void;
};
const kinds: Record<Step["agent"], string> = {
  read: "AI review · Analyze PR",
  write: "AI draft · Edit a file",
  command: "Run command · Custom script",
  dotnet: "Run command · .NET tests",
  approval: "Human approval · Admin decision",
  wait: "Wait · Pause for a duration",
  deployment: "Check · GitHub deployment",
  newrelic: "Check · New Relic",
  notify: "Notification · Slack DM to PR author",
  proposal: "Action · Open draft PR",
};
function reachable(graph: Graph, target: string, skip?: string) {
  const todo = [graph.entry, graph.merged?.entry],
    seen = new Set<string>();
  while (todo.length) {
    const id = todo.pop();
    if (!id || skip === id || seen.has(id)) continue;
    if (id === target) return true;
    seen.add(id);
    const from = graph.steps.find((s) => s.id === id);
    if (from)
      todo.push(
        from.yes ?? undefined,
        from.no ?? undefined,
        from.retry?.target,
      );
  }
  return false;
}
function valid(graph: Graph) {
  const path = new Set<string>(),
    visited = new Set<string>();
  function visit(id: string): boolean {
    if (path.has(id)) return false;
    if (visited.has(id)) return true;
    const step = graph.steps.find((s) => s.id === id);
    if (
      !step ||
      !step.name.trim() ||
      ((step.agent === "deployment" || step.agent === "newrelic") &&
        (!step.instructions.trim() ||
          !step.check ||
          step.check.interval < 1 ||
          step.check.timeout < step.check.interval ||
          step.check.timeout > 10080 ||
          (step.agent === "newrelic" &&
            (!step.check.account ||
              !/^select /i.test(step.instructions.trim()))))) ||
      (step.agent === "wait" &&
        (!Number.isInteger(step.delayMinutes) ||
          (step.delayMinutes ?? 0) < 1 ||
          (step.delayMinutes ?? 0) > 10080 ||
          step.no ||
          step.retry)) ||
      (step.agent === "notify" &&
        (!step.instructions.trim() ||
          step.instructions.length > 2000 ||
          step.yes ||
          step.no ||
          step.retry)) ||
      (step.agent === "proposal" &&
        (graph.entry === id ||
          graph.steps.some(
            (t) =>
              t.no === id ||
              t.retry?.target === id ||
              (t.yes === id && t.agent !== "command" && t.agent !== "dotnet"),
          ))) ||
      (step.agent === "write" && !step.path?.trim()) ||
      ((step.agent === "write" ||
        step.agent === "approval" ||
        step.agent === "command") &&
        !step.instructions.trim())
    )
      return false;
    path.add(id);
    if ((step.yes && !visit(step.yes)) || (step.no && !visit(step.no)))
      return false;
    path.delete(id);
    visited.add(id);
    return true;
  }
  if (graph.merged) {
    if (
      !/^[a-zA-Z0-9._/-]{1,200}$/.test(graph.merged.branch) ||
      !visit(graph.merged.entry)
    )
      return false;
    const back = graph.steps.find((s) => visited.has(s.id) && s.retry)?.retry;
    if (back && !visit(back.target)) return false;
    if (
      graph.steps.some(
        (s) =>
          visited.has(s.id) &&
          (s.agent === "proposal" || s.agent === "notify" || s.publish),
      )
    )
      return false;
  } else if (!graph.entry) return false;
  if (graph.entry && !visit(graph.entry)) return false;
  const rules = graph.steps.filter((s) => s.retry);
  if (rules.length > 1) return false;
  if (rules.length) {
    const check = rules[0],
      rule = check.retry!;
    if (
      !visited.has(check.id) ||
      !visit(rule.target) ||
      rule.target === check.id
    )
      return false;
    const reaches = new Set([check.id]);
    for (let i = 0; i < graph.steps.length; i++)
      for (const s of graph.steps)
        if ((s.yes && reaches.has(s.yes)) || (s.no && reaches.has(s.no)))
          reaches.add(s.id);
    if (!reaches.has(rule.target)) return false;
    const branch = new Set([rule.target]);
    for (let i = 0; i < graph.steps.length; i++)
      for (const s of graph.steps)
        if (branch.has(s.id)) {
          if (s.publish && reaches.has(s.id)) return false;
          if (s.yes) branch.add(s.yes);
          if (s.no) branch.add(s.no);
        }
  }
  return (
    visited.size === graph.steps.length &&
    graph.steps.every((step) =>
      (step.inputs ?? []).every(
        (id) => id !== step.id && !reachable(graph, step.id, id),
      ),
    )
  );
}
export function Workflow({
  project: p,
  agents,
  send,
  model,
  profiles,
  saveProfile,
  runs,
  busy,
  save,
  select,
  settings,
  trial,
  helper,
}: Props) {
  const [graph, edit] = useState<Graph>(() =>
    p.graph ? JSON.parse(p.graph) : { entry: "", steps: [] },
  );
  const [dirty, change] = useState(false);
  const [version, setVersion] = useState(p.workflow);
  const edits = useRef(0);
  const conflict = dirty && version !== p.workflow;
  function reload() {
    edit(p.graph ? JSON.parse(p.graph) : { entry: "", steps: [] });
    setVersion(p.workflow);
    pick(null);
    change(false);
  }
  useEffect(() => {
    if (!dirty && version !== p.workflow) reload();
  }, [p.workflow, dirty, version]);

  const [creating, create] = useState<string | null>(null);
  const [picked, pick] = useState<string | null>(null);
  function update(next: Graph) {
    edits.current++;
    change(true);
    edit(next);
  }
  function modify(id: string, patch: Partial<Step>) {
    if (
      graph.steps.find((s) => s.id === id)?.origin?.linked &&
      Object.keys(patch).some((k) =>
        ["actor", "agent", "instructions", "criteria", "exclusive"].includes(k),
      )
    ) {
      if (
        !confirm(
          "Make this a local step before editing shared settings? Other projects will keep the shared version.",
        )
      )
        return;
      patch.origin = undefined;
    }
    update({
      ...graph,
      steps: graph.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });
  }
  function add(template?: Step) {
    const id = crypto.randomUUID();
    pick(id);
    update({
      ...graph,
      entry: graph.steps.length ? graph.entry : id,
      steps: [
        ...graph.steps,
        {
          name: "Step " + (graph.steps.length + 1),
          agent: "read",
          instructions: "",
          project: "",
          publish: false,
          yes: null,
          no: null,
          ...template,
          id,
        },
      ],
    });
  }
  function remove(id: string) {
    update({
      ...graph,
      merged: graph.merged?.entry === id ? undefined : graph.merged,
      entry: graph.entry === id ? "" : graph.entry,
      steps: graph.steps
        .filter((s) => s.id !== id)
        .map((s) => ({
          ...s,
          inputs: s.inputs?.filter((source) => source !== id),
          retry: s.retry?.target === id ? undefined : s.retry,
          yes: s.yes === id ? null : s.yes,
          no: s.no === id ? null : s.no,
        })),
    });
  }
  const allowed = draftPaths(p);
  function denied(step: Step) {
    if ((step.agent === "read" || step.agent === "write") && !step.actor)
      return "Choose an agent for this AI step.";
    if (step.agent !== "write" || !step.path) return "";
    const path = step.path;
    if (allowed && !allowed.some((dir) => path.startsWith(dir)))
      return "Project draft access excludes this file. Check Project settings.";
    const actor = agents.find((a) => a.id === step.actor);
    if (
      step.actor &&
      (!actor || !config(actor).draftPaths.some((dir) => path.startsWith(dir)))
    )
      return "The selected agent cannot draft changes in this directory.";
    return "";
  }
  const deniedStep = graph.steps.find(denied);
  const complete = valid(graph) && !deniedStep;
  const index = Math.max(
    0,
    graph.steps.findIndex((x) => x.id === picked),
  );
  const s = graph.steps[index] as Step | undefined;
  const i = index;
  const named = (id: string | null | undefined) =>
    graph.steps.find((x) => x.id === id);
  const jump = (id: string | null) => {
    const target = named(id);
    return target ? (
      <button className="wfJump" onClick={() => pick(target.id)}>
        {target.name || "Unnamed step"}
      </button>
    ) : (
      <span>End</span>
    );
  };
  const last =
    s && runs.find((r) => r.version === p.workflow && r.step === s.id);
  const branches = !!s && s.agent !== "notify" && s.agent !== "proposal";
  const waiting = runs.filter(
    (r) =>
      r.version &&
      ["Waiting", "Trial ready", "Awaiting approval"].includes(r.state),
  );
  return (
    <section className="wf">
      <div className="wfHead">
        <div>
          <h2>{p.repo}</h2>
          <small>
            {p.workflow ? "v" + p.workflow : "No workflow"} ·{" "}
            {p.enabled ? "Watching pull requests" : "Automation off"}
          </small>
        </div>
        <button onClick={settings}>Project settings</button>
        {profiles.length > 0 && (
          <select
            aria-label="Add saved step"
            disabled={graph.steps.length >= 32}
            value=""
            onChange={(e) => {
              const profile = profiles.find((x) => x.name === e.target.value);
              if (profile)
                add({
                  ...JSON.parse(profile.body),
                  origin: {
                    name: profile.name,
                    version: profile.version,
                    linked: true,
                  },
                });
            }}
          >
            <option value="">Saved steps…</option>
            {profiles.map((x) => (
              <option key={x.name} value={x.name}>
                {x.name} · v{x.version}
              </option>
            ))}
          </select>
        )}
        <button disabled={graph.steps.length >= 32} onClick={() => add()}>
          Add step
        </button>
        <button
          className="primary"
          disabled={!dirty || busy || !complete || conflict}
          onClick={() => {
            if (
              graph.steps.some(
                (s) => s.agent === "dotnet" || s.agent === "command",
              ) &&
              !confirm(
                "Run PR code automatically on new same-repository commits? Jobs can access the network and configured private packages inside the VM. Enable only for trusted contributors.",
              )
            )
              return;
            if (
              graph.steps.some((s) => s.publish) &&
              !confirm(
                "Allow selected steps to post review comments when project publication is enabled?",
              )
            )
              return;
            const serial = edits.current;
            save(graph, () => {
              if (serial === edits.current) change(false);
            });
          }}
        >
          Save workflow
        </button>
      </div>
      {conflict && (
        <p className="wfBlank" role="alert">
          Workflow v{p.workflow} was saved while you edited v{version}. Your
          local edits are still here.{" "}
          <button onClick={reload}>Discard edits and load v{p.workflow}</button>
        </p>
      )}
      {dirty && waiting.length > 0 && (
        <p className="wfBlank">
          Pending runs keep their original workflow. Select a run to review or
          cancel it.{" "}
          {waiting.map((r) => (
            <button key={r.id} onClick={() => select(r.id)}>
              Run #{r.id} · v{r.version}
            </button>
          ))}
        </p>
      )}
      {!s ? (
        <p className="wfBlank">
          Add a step to decide how MergeYard handles pull requests.
        </p>
      ) : (
        <div className="wfBody">
          <div className="wfCanvas">
            {deniedStep && (
              <p role="alert">
                {deniedStep.name} · {denied(deniedStep)}
              </p>
            )}
            {!complete && !deniedStep && (
              <p role="alert">
                Name and connect every step from the start. Use only one retry
                path. It must return to the check without publishing.
              </p>
            )}
            <h3 className="wfCaption">Triggers</h3>
            <div className="wfTriggers">
              <label>
                Pull request starts at{" "}
                <select
                  value={graph.entry}
                  onChange={(e) => update({ ...graph, entry: e.target.value })}
                >
                  <option value="">Off</option>
                  {graph.steps.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                After merge, start at{" "}
                <select
                  value={graph.merged?.entry ?? ""}
                  onChange={(e) =>
                    update({
                      ...graph,
                      merged: e.target.value
                        ? {
                            entry: e.target.value,
                            branch: graph.merged?.branch ?? "",
                          }
                        : undefined,
                    })
                  }
                >
                  <option value="">Off</option>
                  {graph.steps.map((step) => (
                    <option key={step.id} value={step.id}>
                      {step.name}
                    </option>
                  ))}
                </select>
              </label>
              {graph.merged && (
                <>
                  <label>
                    Target branch
                    <input
                      placeholder="Branch name"
                      value={graph.merged.branch}
                      onChange={(e) =>
                        update({
                          ...graph,
                          merged: {
                            entry: graph.merged!.entry,
                            branch: e.target.value,
                          },
                        })
                      }
                    />
                  </label>
                  <p>
                    New merges use the merge commit. Slack messages, published
                    reviews and draft PRs are unavailable on this path.
                  </p>
                </>
              )}
            </div>
            <h3 className="wfCaption">Steps</h3>
            <ol className="wfFlow">
              {graph.steps.map((step, n) => {
                const run = runs.find(
                  (r) => r.version === p.workflow && r.step === step.id,
                );
                const starts = [
                  graph.entry === step.id && "pull request",
                  graph.merged?.entry === step.id &&
                    "after merge" +
                      (graph.merged.branch
                        ? " into " + graph.merged.branch
                        : ""),
                ].filter(Boolean);
                return (
                  <li key={step.id} className={n === index ? "on" : ""}>
                    {starts.length > 0 && (
                      <span className="wfStart">
                        Starts on {starts.join(" and ")}
                      </span>
                    )}
                    <button
                      className="wfPick"
                      aria-label={
                        "Step " + (n + 1) + ": " + (step.name || "Unnamed step")
                      }
                      aria-current={n === index ? "true" : undefined}
                      onClick={() => pick(step.id)}
                    >
                      <span className="wfNum">{n + 1}</span>
                      <span className="wfName">
                        {step.name || "Unnamed step"}
                      </span>
                      <span className="wfKind">
                        {kinds[step.agent]}
                        {step.actor &&
                          " · " +
                            (agents.find((a) => a.id === step.actor)?.name ??
                              "Unavailable agent")}
                      </span>
                    </button>
                    <dl>
                      {!step.yes && !step.no && !step.retry ? (
                        <div>
                          <dd>Ends here</dd>
                        </div>
                      ) : step.agent === "wait" ? (
                        <div>
                          <dt>Next</dt>
                          <dd>{jump(step.yes)}</dd>
                        </div>
                      ) : (
                        <>
                          <div className="yes">
                            <dt>Yes</dt>
                            <dd>{jump(step.yes)}</dd>
                          </div>
                          <div className="no">
                            <dt>No</dt>
                            <dd>
                              {step.retry && (
                                <>
                                  <span>retry via</span>
                                  {jump(step.retry.target)}
                                  <span>up to {step.retry.limit}×, then</span>
                                </>
                              )}
                              {jump(step.no)}
                            </dd>
                          </div>
                        </>
                      )}
                      {run && !dirty && (
                        <div>
                          <dt>Last</dt>
                          <dd>
                            <button
                              type="button"
                              className={
                                run.state === "Trial ready"
                                  ? "reviewPending"
                                  : undefined
                              }
                              onClick={() => select(run.id)}
                            >
                              Run #{run.id} ·{" "}
                              {run.answer === null
                                ? run.state
                                : run.answer
                                  ? "Yes"
                                  : "No"}
                            </button>
                          </dd>
                        </div>
                      )}
                    </dl>
                  </li>
                );
              })}
            </ol>
          </div>
          <section
            className="wfPanel"
            aria-label={"Step " + (i + 1) + " details"}
          >
            <h3 className="wfCaption">Step {i + 1}</h3>
            {s.origin && (
              <small>
                {s.origin.linked ? "Linked to" : "Copied from"} {s.origin.name}{" "}
                · v{s.origin.version}
                {s.origin.linked && (
                  <button onClick={() => modify(s.id, { origin: undefined })}>
                    Make local
                  </button>
                )}
              </small>
            )}
            <label>
              Name
              <input
                aria-label={"Step " + (i + 1) + " name"}
                maxLength={100}
                value={s.name}
                onChange={(e) => modify(s.id, { name: e.target.value })}
              />
            </label>
            <label>
              Step type
              <select
                aria-label={"Step type for step " + (i + 1)}
                value={s.agent}
                onChange={(e) =>
                  modify(s.id, {
                    inputs: [],
                    agent: e.target.value as Step["agent"],
                    actor: undefined,
                    exclusive: false,
                    delayMinutes: e.target.value === "wait" ? 5 : undefined,
                    criteria: undefined,
                    identity: undefined,
                    check: ["deployment", "newrelic"].includes(e.target.value)
                      ? {
                          interval: 5,
                          timeout: 60,
                          account: 0,
                          region: "US",
                        }
                      : undefined,
                    ...(["proposal", "notify"].includes(e.target.value)
                      ? { yes: null, no: null, retry: undefined }
                      : e.target.value === "wait"
                        ? { no: null, retry: undefined }
                        : {}),
                    path: "",
                    project: "",
                    instructions: "",
                    publish: false,
                  })
                }
              >
                {(Object.keys(kinds) as Step["agent"][]).map((kind) => (
                  <option key={kind} value={kind}>
                    {kinds[kind]}
                  </option>
                ))}
              </select>
            </label>
            {(s.agent === "read" || s.agent === "write") && (
              <>
                <label>
                  Agent
                  <select
                    aria-label={"Agent for step " + (i + 1)}
                    value={s.actor ?? ""}
                    onChange={(e) =>
                      modify(s.id, {
                        actor: e.target.value || undefined,
                        identity: undefined,
                      })
                    }
                  >
                    <option value="" disabled>
                      Choose agent…
                    </option>
                    {agents.map((a) => (
                      <option
                        key={a.id}
                        value={a.id}
                        disabled={
                          s.agent === "write" && !config(a).draftPaths.length
                        }
                      >
                        {a.name} · v{a.version}
                      </option>
                    ))}
                  </select>
                </label>
                {creating === s.id ? (
                  <AgentEditor
                    model={model}
                    busy={busy}
                    send={send}
                    close={() => create(null)}
                  />
                ) : (
                  <button onClick={() => create(s.id)}>New agent</button>
                )}
                {agents
                  .filter((a) => a.id === s.actor)
                  .map((a) => (
                    <small key={a.id}>
                      {config(a).model} ·{" "}
                      {s.agent === "read"
                        ? "Read only"
                        : "Drafts in " + config(a).draftPaths.join(", ")}
                    </small>
                  ))}
              </>
            )}
            {s.check ? (
              <>
                {s.agent === "newrelic" ? (
                  <>
                    <label>
                      Account ID
                      <input
                        type="number"
                        min="1"
                        value={s.check.account || ""}
                        onChange={(e) =>
                          modify(s.id, {
                            check: {
                              ...s.check!,
                              account: Number(e.target.value),
                            },
                          })
                        }
                      />
                    </label>
                    <label>
                      Region
                      <select
                        value={s.check.region}
                        onChange={(e) =>
                          modify(s.id, {
                            check: {
                              ...s.check!,
                              region: e.target.value,
                            },
                          })
                        }
                      >
                        {["US", "EU", "JP"].map((region) => (
                          <option key={region}>{region}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      NRQL
                      <textarea
                        spellCheck={false}
                        placeholder="SELECT count(*) AS result FROM Transaction"
                        value={s.instructions}
                        onChange={(e) =>
                          modify(s.id, { instructions: e.target.value })
                        }
                      />
                    </label>
                    <p>
                      Return one number named result. A positive value means Yes
                      immediately. Zero or no data waits until timeout. Use{" "}
                      {"{{sha}}"} for the commit.
                    </p>
                  </>
                ) : (
                  <label>
                    Deployment environment (exact commit only)
                    <input
                      value={s.instructions}
                      onChange={(e) =>
                        modify(s.id, { instructions: e.target.value })
                      }
                    />
                  </label>
                )}
                <div className="wfPair">
                  <label>
                    Check every (minutes)
                    <input
                      type="number"
                      min="1"
                      value={s.check.interval}
                      onChange={(e) =>
                        modify(s.id, {
                          check: {
                            ...s.check!,
                            interval: Number(e.target.value),
                          },
                        })
                      }
                    />
                  </label>
                  <label>
                    Follow No after (minutes)
                    <input
                      type="number"
                      min={s.check.interval}
                      max="10080"
                      value={s.check.timeout}
                      onChange={(e) =>
                        modify(s.id, {
                          check: {
                            ...s.check!,
                            timeout: Number(e.target.value),
                          },
                        })
                      }
                    />
                  </label>
                </div>
              </>
            ) : s.agent === "read" ? (
              <>
                <label>
                  Task instructions
                  <textarea
                    maxLength={4000}
                    placeholder="Review the diff for concrete bugs"
                    value={s.instructions}
                    onChange={(e) =>
                      modify(s.id, { instructions: e.target.value })
                    }
                  />
                </label>
                <label className="wfCheck">
                  <input
                    type="checkbox"
                    checked={s.publish}
                    onChange={(e) =>
                      modify(s.id, { publish: e.target.checked })
                    }
                  />{" "}
                  Allow PR comment
                </label>
              </>
            ) : s.agent === "write" ? (
              <>
                <label>
                  Source path
                  <input
                    required
                    spellCheck={false}
                    value={s.path ?? ""}
                    placeholder="src/Example.cs"
                    onChange={(e) => modify(s.id, { path: e.target.value })}
                  />
                </label>
                <label>
                  Change instructions
                  <textarea
                    required
                    maxLength={4000}
                    value={s.instructions}
                    onChange={(e) =>
                      modify(s.id, { instructions: e.target.value })
                    }
                  />
                </label>
                {s.path && !denied(s) && <small>Draft access · {s.path}</small>}
                <p>
                  The model receives this file and selected inputs. Later VM
                  steps apply the draft to the same commit. Nothing is pushed.
                </p>
              </>
            ) : s.agent === "wait" ? (
              <>
                <label>
                  Wait in minutes
                  <input
                    type="number"
                    min={1}
                    max={10080}
                    value={s.delayMinutes || ""}
                    onChange={(e) =>
                      modify(s.id, { delayMinutes: Number(e.target.value) })
                    }
                  />
                </label>
                <p>
                  The timer survives restarts and uses no runner. The commit is
                  checked again before continuing.
                </p>
              </>
            ) : s.agent === "command" ? (
              <>
                <label>
                  Ubuntu VM command
                  <textarea
                    className="wfCode"
                    spellCheck={false}
                    value={s.instructions}
                    maxLength={4000}
                    onChange={(e) =>
                      modify(s.id, { instructions: e.target.value })
                    }
                  />
                </label>
                <p>
                  Exit 0 for Yes, 10 for No. Other codes block this step. Keep
                  secrets out of the script.
                </p>
              </>
            ) : s.agent === "notify" ? (
              <>
                <label>
                  Message to PR author
                  <textarea
                    value={s.instructions}
                    maxLength={2000}
                    onChange={(e) =>
                      modify(s.id, { instructions: e.target.value })
                    }
                  />
                </label>
                <p>
                  This ends the workflow. Up to three notification runs per PR.
                  Link accounts in Projects and enable publication for delivery.
                  Trials only show a preview.
                </p>
              </>
            ) : s.agent === "proposal" ? (
              <p>
                Connect the Yes path of a command or test that checks a draft.
                An administrator reviews the changes before MergeYard opens a
                draft PR against the source branch. Publication must be enabled.
              </p>
            ) : s.agent === "approval" ? (
              <label>
                Question for the administrator
                <textarea
                  value={s.instructions}
                  maxLength={4000}
                  onChange={(e) =>
                    modify(s.id, { instructions: e.target.value })
                  }
                />
              </label>
            ) : (
              <label>
                Test project
                <input
                  spellCheck={false}
                  value={s.project}
                  placeholder="Repository default"
                  onChange={(e) => modify(s.id, { project: e.target.value })}
                />
              </label>
            )}
            {(s.agent === "read" || s.agent === "write") && (
              <>
                <label>
                  Success criteria
                  <textarea
                    value={s.criteria ?? ""}
                    maxLength={2000}
                    placeholder={
                      s.agent === "read"
                        ? s.instructions.trim()
                          ? "The task requirements above are satisfied"
                          : "No concrete bugs in the patch"
                        : "Produce a minimal applicable replacement"
                    }
                    onChange={(e) => modify(s.id, { criteria: e.target.value })}
                  />
                </label>
                <small>
                  {s.agent === "read"
                    ? "Yes means the criteria are met."
                    : "An applied edit still needs separate verification."}
                </small>
                {!denied(s) && (s.agent === "read" || s.path) && (
                  <PromptPreview
                    key={JSON.stringify([
                      s,
                      p.draftVersion,
                      agents.find((a) => a.id === s.actor)?.version,
                    ])}
                    step={s}
                    repo={p.repo}
                  />
                )}
              </>
            )}
            {(s.agent === "read" || s.agent === "write") &&
              graph.steps.length > 1 && (
                <>
                  {s.agent === "write" &&
                    !s.inputs?.length &&
                    graph.steps.some((t) => t.retry?.target === s.id) && (
                      <small role="alert">
                        This draft cannot see why the check failed. Select its
                        result below to include it.
                      </small>
                    )}
                  <details className="wfInputs">
                    <summary>
                      Previous results ({s.inputs?.length ?? 0})
                    </summary>
                    <small>
                      Selected outputs go to the model. Only steps on every
                      route here are available. Standalone trials omit prior
                      results.
                    </small>
                    {graph.steps
                      .filter((source) => source.id !== s.id)
                      .map((source) => {
                        const checked = !!s.inputs?.includes(source.id);
                        const eligible =
                          reachable(graph, s.id) &&
                          !reachable(graph, s.id, source.id);
                        return (
                          <label className="wfCheck" key={source.id}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={
                                !checked &&
                                (!eligible || (s.inputs?.length ?? 0) >= 8)
                              }
                              onChange={(e) =>
                                modify(s.id, {
                                  inputs: e.target.checked
                                    ? [...(s.inputs ?? []), source.id]
                                    : s.inputs?.filter((x) => x !== source.id),
                                })
                              }
                            />
                            {source.name}
                            {["command", "dotnet"].includes(source.agent)
                              ? " · command log"
                              : ""}
                            {checked && !eligible
                              ? " · remove unavailable input"
                              : ""}
                          </label>
                        );
                      })}
                  </details>
                </>
              )}
            {(s.agent === "command" || s.agent === "dotnet") && (
              <label className="wfCheck">
                <input
                  type="checkbox"
                  checked={!!s.exclusive}
                  onChange={(e) =>
                    modify(s.id, { exclusive: e.target.checked })
                  }
                />{" "}
                Run alone for fixed ports
              </label>
            )}
            {branches && (
              <>
                <h3 className="wfCaption">Connections</h3>
                <div>
                  {(s.agent === "wait"
                    ? (["yes"] as const)
                    : (["yes", "no"] as const)
                  ).map((key) => (
                    <label key={key} className={key}>
                      {s.agent === "wait"
                        ? "Next"
                        : key === "yes"
                          ? "Yes"
                          : s.retry
                            ? "No after retries"
                            : "No"}
                      <select
                        aria-label={
                          (s.agent === "wait" ? "Next" : key) +
                          " after step " +
                          (i + 1)
                        }
                        value={s[key] || ""}
                        onChange={(e) =>
                          modify(s.id, { [key]: e.target.value || null })
                        }
                      >
                        <option value="">End</option>
                        {graph.steps
                          .filter((t) => t.id !== s.id)
                          .map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  ))}
                </div>
              </>
            )}
            {branches &&
              s.agent !== "wait" &&
              (s.retry || !graph.steps.some((t) => t.retry)) &&
              graph.steps.length > 1 && (
                <div className="wfPair">
                  <label>
                    On No, retry via
                    <select
                      value={s.retry?.target ?? ""}
                      onChange={(e) =>
                        modify(s.id, {
                          retry: e.target.value
                            ? {
                                target: e.target.value,
                                limit: s.retry?.limit ?? 1,
                              }
                            : undefined,
                        })
                      }
                    >
                      <option value="">No retry</option>
                      {graph.steps
                        .filter((t) => t.id !== s.id)
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  {s.retry && (
                    <label>
                      Maximum retries
                      <select
                        value={s.retry.limit}
                        onChange={(e) =>
                          modify(s.id, {
                            retry: {
                              target: s.retry!.target,
                              limit: Number(e.target.value),
                            },
                          })
                        }
                      >
                        {[1, 2, 3].map((n) => (
                          <option key={n}>{n}</option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}
            <div className="wfActions">
              {last && !dirty && (
                <button onClick={() => select(last.id)}>
                  Run #{last.id} ·{" "}
                  {last.answer === null
                    ? last.state
                    : last.answer
                      ? "Yes"
                      : "No"}
                </button>
              )}
              {!dirty &&
                s.agent !== "proposal" &&
                s.agent !== "approval" &&
                s.agent !== "wait" && (
                  <button onClick={() => trial(s)}>Try this step</button>
                )}
              {!dirty && (
                <button onClick={() => helper(s)}>Ask about this step</button>
              )}
              {["read", "write", "command", "dotnet"].includes(s.agent) && (
                <button
                  disabled={busy || !!denied(s)}
                  onClick={() => saveProfile(s)}
                >
                  Save step
                </button>
              )}
              <button className="wfRemove" onClick={() => remove(s.id)}>
                Remove step
              </button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}

function PromptPreview({ step, repo }: { step: Step; repo: string }) {
  const [preview, set] = useState<{
    system: string;
    model: string;
    content: string;
  }>();
  const [error, fail] = useState(false);
  async function load() {
    fail(false);
    try {
      const response = await fetch("/api/v1/workflows/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo, step }),
      });
      if (!response.ok) throw Error();
      set(await response.json());
    } catch {
      fail(true);
    }
  }
  return (
    <details
      className="wfInputs"
      onToggle={(e) => {
        if (e.currentTarget.open && !preview) void load();
      }}
    >
      <summary>Preview prompt</summary>
      {error ? (
        <small role="alert">
          Cannot prepare this prompt. Check the agent, permissions and step
          settings.
        </small>
      ) : preview ? (
        <>
          <small>{preview.model} · System instructions</small>
          <pre>{preview.system}</pre>
          <small>
            Data placeholders · Filled at runtime. Preview stays on this server.
          </small>
          <pre>{preview.content}</pre>
        </>
      ) : (
        <small>Preparing preview…</small>
      )}
    </details>
  );
}

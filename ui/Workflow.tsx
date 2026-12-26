import { useState } from "react";
export type Profile = { name: string; version: number; body: string };
export type Step = {
  origin?: { name: string; version: number };
  id: string;
  name: string;
  agent:
    | "read"
    | "dotnet"
    | "approval"
    | "command"
    | "write"
    | "notify"
    | "proposal"
    | "deployment"
    | "newrelic";
  check?: {
    interval: number;
    timeout: number;
    account: number;
    region: string;
  };
  path?: string;
  instructions: string;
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
type Props = {
  project: {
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
  save: (graph: Graph) => void;
  select: (id: number) => void;
  settings: () => void;
  trial: (s: Step) => void;
  helper: (s: Step) => void;
  profiles: Profile[];
  saveProfile: (s: Step) => void;
};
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
  return visited.size === graph.steps.length;
}
export function Workflow({
  project: p,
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
  function update(next: Graph) {
    change(true);
    edit(next);
  }
  function modify(id: string, patch: Partial<Step>) {
    update({
      ...graph,
      steps: graph.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });
  }
  function add(template?: Step) {
    const id = crypto.randomUUID();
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
          retry: s.retry?.target === id ? undefined : s.retry,
          yes: s.yes === id ? null : s.yes,
          no: s.no === id ? null : s.no,
        })),
    });
  }
  const complete = valid(graph);
  return (
    <section className="lane">
      <div className="flowHead">
        <h2>{p.repo}</h2>
        <small>
          {p.workflow ? "v" + p.workflow : "No workflow"} ·{" "}
          {p.enabled ? "Watching pull requests" : "Automation off"}
        </small>
        <button onClick={settings}>Project settings</button>
        {profiles.length > 0 && (
          <select
            aria-label="Add from agent library"
            disabled={graph.steps.length >= 32}
            value=""
            onChange={(e) => {
              const profile = profiles.find((x) => x.name === e.target.value);
              if (profile)
                add({
                  ...JSON.parse(profile.body),
                  origin: { name: profile.name, version: profile.version },
                });
            }}
          >
            <option value="">Use agent…</option>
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
          disabled={!dirty || busy || !complete}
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
            save(graph);
          }}
        >
          Save workflow
        </button>
      </div>
      {!graph.steps.length ? (
        <p>Add a step to decide how MergeYard handles pull requests.</p>
      ) : (
        <>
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
          {!complete && (
            <p role="alert">
              Name and connect every step from the start. Use only one retry
              path. It must return to the check without publishing.
            </p>
          )}
          <div className="steps">
            {graph.steps.map((s, i) => {
              const last = runs.find(
                (r) => r.version === p.workflow && r.step === s.id,
              );
              return (
                <div key={s.id}>
                  {s.origin && (
                    <small>
                      Copied from {s.origin.name} · v{s.origin.version}
                      {profiles.some(
                        (p) =>
                          p.name === s.origin?.name &&
                          p.version > s.origin.version,
                      )
                        ? " · Newer settings available"
                        : ""}
                    </small>
                  )}
                  <label>
                    Step {i + 1}
                    <input
                      aria-label={"Step " + (i + 1) + " name"}
                      maxLength={100}
                      value={s.name}
                      onChange={(e) => modify(s.id, { name: e.target.value })}
                    />
                  </label>
                  <label>
                    Agent
                    <select
                      aria-label={"Agent for step " + (i + 1)}
                      value={s.agent}
                      onChange={(e) =>
                        modify(s.id, {
                          agent: e.target.value as Step["agent"],
                          check: ["deployment", "newrelic"].includes(
                            e.target.value,
                          )
                            ? {
                                interval: 5,
                                timeout: 60,
                                account: 0,
                                region: "US",
                              }
                            : undefined,
                          ...(["proposal", "notify"].includes(e.target.value)
                            ? { yes: null, no: null, retry: undefined }
                            : {}),
                          path: "",
                          project: "",
                          instructions: "",
                          publish: false,
                        })
                      }
                    >
                      <option value="deployment">
                        Check · GitHub deployment
                      </option>
                      <option value="newrelic">Check · New Relic</option>
                      <option value="read">Read · Analyze PR</option>
                      <option value="notify">
                        Notify · Slack DM to PR author
                      </option>
                      <option value="proposal">
                        Open draft PR · Admin approval
                      </option>
                      <option value="approval">Human · Admin decision</option>
                      <option value="write">Write · Draft an edit</option>
                      <option value="command">Run · Custom command</option>
                      <option value="dotnet">Run · .NET tests</option>
                    </select>
                  </label>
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
                              placeholder="SELECT count(*) AS result FROM Transaction"
                              value={s.instructions}
                              onChange={(e) =>
                                modify(s.id, { instructions: e.target.value })
                              }
                            />
                          </label>
                          <p>
                            Return one number named result. A positive value
                            means Yes immediately. Zero or no data waits until
                            timeout. Use {"{{sha}}"} for the commit.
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
                    </>
                  ) : s.agent === "read" ? (
                    <>
                      <label>
                        When should the answer be Yes?
                        <textarea
                          maxLength={4000}
                          placeholder="No bugs found in the diff"
                          value={s.instructions}
                          onChange={(e) =>
                            modify(s.id, { instructions: e.target.value })
                          }
                        />
                      </label>
                      <label>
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
                          value={s.path ?? ""}
                          placeholder="src/Example.cs"
                          onChange={(e) =>
                            modify(s.id, { path: e.target.value })
                          }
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
                      <small>
                        The model receives this file and the previous result.
                        Later VM steps apply the draft to the same commit.
                        Nothing is pushed.
                      </small>
                    </>
                  ) : s.agent === "command" ? (
                    <label>
                      Ubuntu VM command
                      <textarea
                        spellCheck={false}
                        value={s.instructions}
                        maxLength={4000}
                        onChange={(e) =>
                          modify(s.id, { instructions: e.target.value })
                        }
                      />
                      <small>
                        Exit 0 for Yes, 10 for No. Other codes block this step.
                        Keep secrets out of the script.
                      </small>
                    </label>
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
                        This ends the workflow. Up to three notification runs
                        per PR. Link accounts in Projects and enable publication
                        for delivery. Trials only show a preview.
                      </p>
                    </>
                  ) : s.agent === "proposal" ? (
                    <small>
                      Connect the Yes path of a command or test that checks a
                      draft. An administrator reviews the changes before
                      MergeYard opens a draft PR against the source branch.
                      Publication must be enabled.
                    </small>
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
                        value={s.project}
                        placeholder="Repository default"
                        onChange={(e) =>
                          modify(s.id, { project: e.target.value })
                        }
                      />
                    </label>
                  )}
                  {(s.agent === "command" || s.agent === "dotnet") && (
                    <label>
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
                  {s.agent !== "notify" &&
                    s.agent !== "proposal" &&
                    (["yes", "no"] as const).map((key) => (
                      <label key={key} className={key}>
                        {key === "yes"
                          ? "Yes"
                          : s.retry
                            ? "No after retries"
                            : "No"}
                        <select
                          aria-label={key + " after step " + (i + 1)}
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
                  {s.agent !== "notify" &&
                    s.agent !== "proposal" &&
                    (s.retry || !graph.steps.some((t) => t.retry)) &&
                    graph.steps.length > 1 && (
                      <>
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
                      </>
                    )}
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
                    s.agent !== "approval" && (
                      <button onClick={() => trial(s)}>Try this step</button>
                    )}
                  {!dirty && (
                    <button onClick={() => helper(s)}>
                      Ask about this step
                    </button>
                  )}
                  {["read", "write", "command", "dotnet"].includes(s.agent) && (
                    <button disabled={busy} onClick={() => saveProfile(s)}>
                      Save as agent
                    </button>
                  )}
                  <button onClick={() => remove(s.id)}>Remove step</button>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}

import { useState } from "react";
type Step = {
  id: string;
  name: string;
  agent: "read" | "dotnet" | "approval" | "command" | "write";
  path?: string;
  instructions: string;
  project: string;
  publish: boolean;
  exclusive?: boolean;
  yes: string | null;
  no: string | null;
};
type Graph = { entry: string; steps: Step[] };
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
  return visit(graph.entry) && visited.size === graph.steps.length;
}
export function Workflow({
  project: p,
  runs,
  busy,
  save,
  select,
  settings,
  trial,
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
  function add() {
    const id = crypto.randomUUID();
    update({
      entry: graph.entry || id,
      steps: [
        ...graph.steps,
        {
          id,
          name: "Step " + (graph.steps.length + 1),
          agent: "read",
          instructions: "",
          project: "",
          publish: false,
          yes: null,
          no: null,
        },
      ],
    });
  }
  function remove(id: string) {
    update({
      entry: graph.entry === id ? "" : graph.entry,
      steps: graph.steps
        .filter((s) => s.id !== id)
        .map((s) => ({
          ...s,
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
        <button disabled={graph.steps.length >= 32} onClick={add}>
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
              <option value="">Choose a step</option>
              {graph.steps.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          {!complete && (
            <p role="alert">
              Name and connect every step from the start. Remove any loops.
            </p>
          )}
          <div className="steps">
            {graph.steps.map((s, i) => {
              const last = runs.find(
                (r) => r.version === p.workflow && r.step === s.id,
              );
              return (
                <div key={s.id}>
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
                          path: "",
                          project: "",
                          instructions: "",
                          publish: false,
                        })
                      }
                    >
                      <option value="read">Read · Analyze PR</option>
                      <option value="approval">Human · Admin decision</option>
                      <option value="write">Write · Draft an edit</option>
                      <option value="command">Run · Custom command</option>
                      <option value="dotnet">Run · .NET tests</option>
                    </select>
                  </label>
                  {s.agent === "read" ? (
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
                  {(["yes", "no"] as const).map((key) => (
                    <label key={key} className={key}>
                      {key === "yes" ? "Yes" : "No"}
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
                  {!dirty && s.agent !== "approval" && (
                    <button onClick={() => trial(s)}>Try this step</button>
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

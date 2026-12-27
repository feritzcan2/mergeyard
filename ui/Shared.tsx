import { useState, useRef, useEffect } from "react";
import { LibraryImpact, type Impact } from "./LibraryImpact";
import {
  config,
  type AgentConfig,
  type AgentRow,
  type AgentProps,
  canDraft,
  describeAccess,
} from "./Agents";
import { describeAgentModel } from "./model";
import type { Graph, Profile, Step } from "./Workflow";
import { copyStep, stepTemplate, templates } from "./templates";
import { AssistantSummary, type AssistantChange } from "./AssistantSummary";

type Shared = {
  kind: "agent" | "savedStep";
  name: string;
  version: number;
  id?: string;
  agent?: AgentConfig;
  step?: Step;
};
export type SubflowChange = {
  kind: "subflow";
  name: string;
  version: number;
  flow?: Graph | null;
};
export type ChangeDetail = {
  impact: Impact;
  change:
    | Shared
    | AssistantChange
    | SubflowChange
    | { kind: "createProject"; name: string };
};
type Approval = {
  reason: string | null;
  items: (ChangeDetail & { title: string })[];
};
export type Preview = ChangeDetail & {
  id: string;
  repo: string | null;
  target?: string;
  groups?: Approval[];
};

// The scope owns the approval. The workflow can belong to a project that
// doesn't exist yet and can depend on definitions in earlier groups.
export function workflowDraft(preview?: Preview) {
  for (const group of preview?.groups ?? [])
    for (const item of group.items)
      if (item.change.kind === "workflow") return item.change;
  if (preview?.change.kind === "workflow") return preview.change;
}

export function SeparateApprovals({ groups }: { groups: Approval[] }) {
  if (groups.length < 2) return null;
  return (
    <div className="separateApprovals">
      <strong>Requires separate approval</strong>
      {groups.slice(1).map((group, i) => (
        <div key={i}>
          {group.items.map((item) => item.title).join(" · ")}
          {group.reason && <small>{group.reason}</small>}
        </div>
      ))}
    </div>
  );
}

export type Applied = {
  createdProject?: string;
  next?: Preview;
  notice?: string;
};
type Send = (
  path: string,
  data: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
) => void;

export function useLibrary(
  send: Send,
  busy: boolean,
  error: string,
  signed: boolean | undefined,
  agents: AgentRow[],
  project?: string,
) {
  const [item, open] = useState<{
    preview: Preview;
    done: (status?: Applied | null) => void;
    undo: boolean;
    cancel?: () => void;
    conflict?: (reason: string) => void;
  }>();
  const scoped = item?.preview.repo;
  useEffect(() => {
    if (!signed || (scoped && scoped !== project)) open(undefined);
  }, [signed, scoped, project]);
  function reviewAssistant(
    preview: Preview,
    done: (status?: Applied | null) => void,
    cancel: () => void,
    conflict: (reason: string) => void,
  ) {
    if (!project || preview.repo !== project || !signed) return cancel();
    open({ preview, done, cancel, conflict, undo: false });
  }
  const shared: AgentProps["send"] = (path, body, done) => {
    const undo = path === "library/previous";
    const input = body as Omit<Shared, "kind">;
    if (!undo && !input.version) return send(path, input, done);
    send(
      undo ? path : "library/preview",
      undo
        ? body
        : { ...input, kind: path === "agents" ? "agent" : "savedStep" },
      (preview) => open({ preview, done, undo }),
    );
  };
  const modal = item && (!scoped || scoped === project) && (
    <ReviewDialog
      key={item.preview.id}
      agents={agents}
      preview={item.preview}
      busy={busy}
      error={error}
      undo={item.undo}
      cancel={() => {
        open(undefined);
        item.cancel?.();
      }}
      apply={(acknowledge) =>
        send(
          "changes/apply",
          { id: item.preview.id, repo: item.preview.repo, acknowledge },
          (status) => {
            open(undefined);
            item.done(status);
          },
          item.conflict
            ? (reason) => {
                open(undefined);
                item.conflict?.(reason);
              }
            : undefined,
        )
      }
    />
  );
  return { shared, modal, reviewAssistant };
}

export function subflowLabel({ name, version, flow }: SubflowChange) {
  if (!flow) return "Remove subflow · " + name + " · v" + version;
  if (!version) return "Create subflow · " + name;
  return "Update subflow · " + name + " · v" + version + " → v" + (version + 1);
}

function actionTitle(change: ChangeDetail["change"], undo: boolean) {
  if (change.kind === "subflow") return subflowLabel(change);
  if (change.kind === "createProject") return "Create project";
  if (change.kind === "workflow")
    return change.version ? "Update workflow" : "Create workflow";
  if (change.kind === "project") return "Review project change";
  return (
    (undo
      ? "Restore previous version of "
      : change.agent || change.step
        ? change.version
          ? "Update "
          : "Create "
        : "Remove ") + change.name
  );
}

function ReviewDialog({
  agents,
  preview,
  busy,
  error,
  cancel,
  apply,
  undo,
}: {
  preview: Preview;
  agents: AgentRow[];
  busy: boolean;
  error: string;
  cancel: () => void;
  apply: (acknowledge: boolean) => void;
  undo: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const { change, impact, groups = [] } = preview;
  const current = groups[0];
  const items = current?.items ?? [preview];
  const together = items.length > 1;
  const scope = preview.target ?? preview.repo;
  // Subflow definitions store agent references. A proposal may create the
  // referenced agent in this same approval, before it appears in the library.
  const definitions = items.flatMap(({ change }) =>
    change.kind === "agent" && change.id && change.agent
      ? [
          {
            id: change.id,
            name: change.name,
            version: change.version + 1,
            config: change.agent,
          },
        ]
      : [],
  );
  function agentOf(id: string) {
    const proposed = definitions.find((a) => a.id === id);
    if (proposed) return proposed;
    const saved = agents.find((a) => a.id === id);
    return (
      saved && {
        name: saved.name,
        version: saved.version,
        config: config(saved),
      }
    );
  }
  return (
    <dialog
      className="changeDialog"
      aria-label={
        preview.repo ? "Review assistant change" : "Review library change"
      }
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) cancel();
      }}
    >
      <LibraryImpact
        title={together ? "Review plan" : actionTitle(change, undo)}
        repo={scope === "@workspace" ? "Workspace" : scope}
        together={together ? items.length : undefined}
        kind={change.kind}
        workflow={
          change.kind === "workflow"
            ? { version: change.version + 1, steps: change.flow.steps.length }
            : undefined
        }
        impact={impact}
        busy={busy}
        onCancel={cancel}
        onApply={apply}
      >
        {error && <p role="alert">{error}</p>}
        {current?.reason && <p className="approvalReason">{current.reason}</p>}
        <SeparateApprovals groups={groups} />
        {items.map(({ change, impact }, index) => (
          <div className="approvalItem" key={index}>
            {together && (
              <h3>
                {index + 1}.{" "}
                {change.kind === "subflow"
                  ? subflowLabel(change)
                  : current.items[index].title}
              </h3>
            )}
            {change.kind === "createProject" ? (
              <p>
                Add <b>{change.name}</b> to MergeYard. This makes no changes on
                GitHub.
              </p>
            ) : change.kind === "workflow" ||
              change.kind === "project" ||
              change.kind === "subflow" ? (
              <AssistantSummary
                change={change}
                impact={impact}
                agentOf={agentOf}
              />
            ) : (
              <Definition
                change={change}
                agents={[...definitions, ...agents]}
              />
            )}
          </div>
        ))}
      </LibraryImpact>
    </dialog>
  );
}
export function Definition({
  change,
  agents,
}: {
  change: Shared;
  agents: Pick<AgentRow, "id" | "name">[];
}) {
  const a = change.agent,
    s = change.step;
  if (a)
    return (
      <>
        <b>{describeAgentModel(a)}</b>
        <pre>{a.expertise}</pre>
        <small>{describeAccess(a)}</small>
      </>
    );
  if (s)
    return (
      <>
        <b>
          {s.agent === "dotnet"
            ? ".NET tests"
            : s.agent === "command"
              ? "Command"
              : s.agent === "write"
                ? "Coding agent"
                : "AI review"}
        </b>
        {s.actor && (
          <p>Agent · {agents.find((a) => a.id === s.actor)?.name || s.actor}</p>
        )}
        <pre>{s.instructions}</pre>
        {s.criteria && <p>Success criteria · {s.criteria}</p>}
        {(s.project || s.path) && (
          <small>
            Default for new steps · {s.project || s.path}. Linked projects keep
            their own paths.
          </small>
        )}
        {s.exclusive && <small>Runs alone on its computer</small>}
      </>
    );
  return <span>The shared definition will be removed.</span>;
}
export function SavedSteps({
  profiles,
  agents,
  busy,
  send,
}: {
  profiles: Profile[];
  agents: AgentRow[];
  busy: boolean;
  send: AgentProps["send"];
}) {
  const [edit, set] = useState<Profile>();
  const source: Step | undefined = edit ? JSON.parse(edit.body) : undefined;
  // Version 0 is a new step, filled from a built-in template.
  const start = (name: string) =>
    set({
      name,
      version: 0,
      body: JSON.stringify(
        copyStep(
          { id: "profile", name, template: name },
          agents.find(
            (a) =>
              a.name === stepTemplate(name)?.role &&
              (stepTemplate(name)?.agent === "read" || canDraft(config(a))),
          )?.id,
        ),
      ),
    });
  return (
    <>
      {!edit && (
        <div className="buttons savedStepNew">
          <button onClick={() => start(templates.steps[0].name)}>
            New saved step
          </button>
        </div>
      )}
      {source && edit && (
        <form
          key={edit.version ? undefined : edit.name}
          className="agentEdit"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const step = {
              ...source,
              actor: data.get("actor") ?? undefined,
              instructions: String(data.get("instructions") ?? ""),
              criteria: String(data.get("criteria") ?? ""),
              exclusive: data.has("exclusive"),
            };
            send(
              "profiles",
              {
                name: String(data.get("name") ?? edit.name).trim(),
                version: edit.version,
                step,
              },
              () => set(undefined),
            );
          }}
        >
          {edit.version ? (
            <h3>
              {edit.name} · v{edit.version}
            </h3>
          ) : (
            <>
              <label>
                Template
                <select
                  value={edit.name}
                  onChange={(e) => start(e.target.value)}
                >
                  {templates.steps.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                      {t.agent === "write" ? " · changes code" : ""}
                    </option>
                  ))}
                </select>
                <small>
                  {stepTemplate(edit.name)?.about} You can edit everything.
                </small>
              </label>
              <label>
                Step name
                <input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={edit.name}
                />
              </label>
            </>
          )}
          {["read", "write"].includes(source.agent) && (
            <label>
              Shared agent
              <select name="actor" required defaultValue={source.actor ?? ""}>
                <option value="">Select an agent</option>
                {agents.map((a) => {
                  const c = config(a);
                  return (
                    <option
                      key={a.id}
                      value={a.id}
                      disabled={source.agent === "write" && !canDraft(c)}
                    >
                      {a.name} · v{a.version} · {describeAgentModel(c)}
                    </option>
                  );
                })}
              </select>
            </label>
          )}
          {source.agent !== "dotnet" && (
            <label>
              {source.agent === "command" ? "Command" : "Shared task"}
              <textarea
                name="instructions"
                defaultValue={source.instructions}
                rows={4}
                required={source.agent !== "read"}
              />
            </label>
          )}
          {["read", "write"].includes(source.agent) && (
            <label>
              Success criteria
              <textarea name="criteria" defaultValue={source.criteria} />
            </label>
          )}
          {["dotnet", "command"].includes(source.agent) && (
            <label>
              <input
                type="checkbox"
                name="exclusive"
                defaultChecked={source.exclusive}
              />
              Run alone for fixed ports
            </label>
          )}
          <small>
            {edit.version
              ? "Existing workflows keep their file paths, inputs, routing and publication settings."
              : "This adds the step to the library only. Ask Assistant to put it in a workflow."}
          </small>
          <div className="buttons">
            <button disabled={busy} className="primary">
              {edit.version ? "Review changes" : "Create saved step"}
            </button>
            <button type="button" onClick={() => set(undefined)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {profiles.map((profile) => {
        const step: Step = JSON.parse(profile.body);
        const actor = agents.find((a) => a.id === step.actor);
        return (
          <article key={profile.name}>
            <div>
              <h3>
                {profile.name} · v{profile.version}
              </h3>
              <small>
                {actor
                  ? actor.name +
                    " · v" +
                    actor.version +
                    " · " +
                    describeAgentModel(config(actor))
                  : step.agent === "dotnet"
                    ? ".NET tests"
                    : "Command"}
              </small>
              <pre>{step.instructions}</pre>
            </div>
            <button disabled={busy || !!edit} onClick={() => set(profile)}>
              Edit saved step
            </button>
            {!!profile.canUndo && (
              <button
                disabled={busy || !!edit}
                onClick={() =>
                  send(
                    "library/previous",
                    {
                      kind: "savedStep",
                      key: profile.name,
                      version: profile.version,
                    },
                    () => {},
                  )
                }
              >
                Restore previous step
              </button>
            )}
            <button
              disabled={busy || !!edit}
              onClick={() =>
                send(
                  "profiles",
                  { name: profile.name, version: profile.version, step: null },
                  () => {},
                )
              }
            >
              Remove saved step
            </button>
          </article>
        );
      })}
    </>
  );
}

import { useState, useRef, useEffect } from "react";
import { LibraryImpact, type Impact } from "./LibraryImpact";
import {
  config,
  type AgentConfig,
  type AgentRow,
  type AgentProps,
} from "./Agents";
import { describeAgentModel } from "./ModelChoice";
import type { Profile, Step } from "./Workflow";
import { AssistantSummary, type AssistantChange } from "./AssistantSummary";

type Shared = {
  kind: "agent" | "savedStep";
  name: string;
  version: number;
  id?: string;
  agent?: AgentConfig;
  step?: Step;
};
export type Preview = {
  id: string;
  repo: string | null;
  impact: Impact;
  change: Shared | AssistantChange | { kind: "createProject"; name: string };
  later?: string[];
  total?: number;
};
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
      apply={() =>
        send(
          "changes/apply",
          { id: item.preview.id, repo: item.preview.repo, acknowledge: true },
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
  apply: () => void;
  undo: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const { change, impact } = preview;
  const title =
    change.kind === "createProject"
      ? "Create project"
      : change.kind === "workflow"
        ? change.version
          ? "Update workflow"
          : "Create workflow"
        : change.kind === "project"
          ? "Review project change"
          : (undo
              ? "Restore previous version of "
              : change.agent || change.step
                ? change.version
                  ? "Update "
                  : "Create "
                : "Remove ") + change.name;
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
        title={title}
        repo={preview.repo === "@workspace" ? "Workspace" : preview.repo}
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
        {!!preview.later?.length && (
          <p>
            Only this change will be applied. Review separately afterward ·{" "}
            {preview.later.join(" → ")}
          </p>
        )}
        {change.kind === "createProject" ? (
          <>
            <b>{change.name}</b>
            <p>
              This adds the repository to MergeYard. It starts no jobs and makes
              no changes on GitHub.
            </p>
          </>
        ) : change.kind === "workflow" || change.kind === "project" ? (
          <AssistantSummary change={change} impact={impact} />
        ) : (
          <Definition change={change} agents={agents} />
        )}
      </LibraryImpact>
    </dialog>
  );
}
export function Definition({
  change,
  agents,
}: {
  change: Shared;
  agents: AgentRow[];
}) {
  const a = change.agent,
    s = change.step;
  if (a)
    return (
      <>
        <b>{describeAgentModel(a)}</b>
        <pre>{a.expertise}</pre>
        <small>
          {a.draftPaths.length
            ? "Drafts in " + a.draftPaths.join(", ")
            : "Read only"}
        </small>
      </>
    );
  if (s)
    return (
      <>
        <b>
          {s.agent === "dotnet"
            ? ".NET tests"
            : s.agent === "command"
              ? "VM command"
              : s.agent === "write"
                ? "AI draft"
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
        {s.exclusive && <small>Exclusive runner access</small>}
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
  return (
    <>
      {source && edit && (
        <form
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
              { name: edit.name, version: edit.version, step },
              () => set(undefined),
            );
          }}
        >
          <h3>
            {edit.name} · v{edit.version}
          </h3>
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
                      disabled={
                        source.agent === "write" && !c.draftPaths.length
                      }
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
              {source.agent === "command" ? "VM command" : "Shared task"}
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
            Existing workflows keep their file paths, inputs, routing and
            publication settings.
          </small>
          <div className="buttons">
            <button disabled={busy} className="primary">
              Review changes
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
                    : "VM command"}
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

import { useState } from "react";
import "./agents.css";

export type AgentRow = {
  id: string;
  name: string;
  version: number;
  body: string;
};
type Config = { model: string; expertise: string; draftPaths: string[] };
export type AgentProps = {
  agents: AgentRow[];
  model?: string;
  busy: boolean;
  send: (path: string, data: unknown, done: () => void) => void;
};
export function config(a: AgentRow): Config {
  return JSON.parse(a.body);
}
export function AgentEditor({
  current,
  model,
  busy,
  send,
  close,
}: { current?: AgentRow; close: (name?: string) => void } & Omit<
  AgentProps,
  "agents"
>) {
  const original = current && config(current);
  return (
    <form
      className="agentEdit"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const read = (key: string) => String(data.get(key) || "").trim();
        const agent: Config = {
          model: read("model"),
          expertise: read("expertise"),
          draftPaths: read("paths")
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
            .map((x) => (x.endsWith("/") ? x : x + "/")),
        };
        if (
          current &&
          !confirm(
            "Apply these settings to every linked project now? Running jobs keep their original settings.",
          )
        )
          return;
        const name = read("name");
        send(
          "agents",
          { id: current?.id, version: current?.version ?? 0, name, agent },
          () => close(name),
        );
      }}
    >
      <label>
        Agent name
        <input
          name="name"
          required
          maxLength={100}
          defaultValue={current?.name}
        />
      </label>
      <label>
        Model ID
        <input
          name="model"
          required
          maxLength={128}
          defaultValue={original?.model ?? model}
        />
      </label>
      <label>
        Expertise
        <textarea
          name="expertise"
          required
          maxLength={8000}
          rows={4}
          defaultValue={original?.expertise}
          placeholder="What should this agent know across tasks?"
        />
      </label>
      <label>
        Draft directories
        <input
          name="paths"
          defaultValue={original?.draftPaths.join(", ")}
          placeholder="src/, tests/"
        />
      </label>
      <small>
        Leave blank for read-only access. Drafts cannot publish code.
      </small>
      <div className="buttons">
        <button className="primary" disabled={busy}>
          {current ? "Save agent" : "Create agent"}
        </button>
        <button type="button" onClick={() => close()}>
          Cancel
        </button>
      </div>
    </form>
  );
}
export function Agents(props: AgentProps) {
  const [edit, set] = useState<AgentRow | "new" | null>(null);
  return (
    <>
      <div className="bar">
        Shared agents
        <button disabled={!!edit} onClick={() => set("new")}>
          New agent
        </button>
      </div>
      {edit && (
        <AgentEditor
          {...props}
          current={edit === "new" ? undefined : edit}
          close={() => set(null)}
        />
      )}
      {!edit && !props.agents.length && (
        <article>
          Set a model and expertise once. Choose a different task in each
          workflow step.
        </article>
      )}
      {props.agents.map((a) => {
        const c = config(a);
        return (
          <article key={a.id}>
            <div>
              <h3>
                {a.name} · v{a.version}
              </h3>
              <small>
                {c.model} ·{" "}
                {c.draftPaths.length
                  ? "Drafts in " + c.draftPaths.join(", ")
                  : "Read only"}
              </small>
              <p>{c.expertise}</p>
            </div>
            <button disabled={!!edit} onClick={() => set(a)}>
              Edit
            </button>
            <button
              disabled={props.busy || !!edit}
              onClick={() => {
                if (
                  confirm(
                    "Remove " + a.name + "? Linked agents cannot be removed.",
                  )
                )
                  props.send(
                    "agents",
                    {
                      id: a.id,
                      name: a.name,
                      version: a.version,
                      remove: true,
                    },
                    () => {},
                  );
              }}
            >
              Remove
            </button>
          </article>
        );
      })}
    </>
  );
}

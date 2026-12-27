import { useState } from "react";
import type { AgentProps } from "./Agents";
import { Field, Settings } from "./Field";
export type ProjectAccess = {
  draftPaths: string | null;
  draftVersion: number;
  autoPublish?: number;
  /** 0 off, 1 with approval, 2 automatic */
  branchPush?: number;
  automation?: number;
};
export function draftPaths(p: ProjectAccess): string[] | null {
  return p.draftPaths == null ? null : JSON.parse(p.draftPaths);
}
export function DraftPolicy({
  project: p,
  busy,
  send,
}: Pick<AgentProps, "busy" | "send"> & {
  project: ProjectAccess & { repo: string; graph: string | null };
}) {
  const paths = draftPaths(p);
  const [mode, choose] = useState(
    paths === null ? "all" : paths.length ? "limit" : "none",
  );
  const [changed, change] = useState(false);
  return (
    <Settings title="Draft access">
      <form
        onChange={() => change(true)}
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const autoPublish = data.get("publishing") === "auto";
          const automation = data.has("automation");
          const branchPush = String(data.get("branchPush"));
          const dirs = String(data.get("dirs") ?? "")
            .split(",")
            .map((d) => d.trim())
            .filter(Boolean)
            .map((d) => (d.endsWith("/") ? d : d + "/"));
          if (mode === "limit" && !dirs.length) return;
          const affected =
            mode === "all" || !p.graph
              ? []
              : JSON.parse(p.graph)
                  .steps.filter(
                    (s: { agent: string; path?: string }) =>
                      s.agent === "write" &&
                      (s.path
                        ? !dirs.some((d) => s.path!.startsWith(d))
                        : !dirs.length),
                  )
                  .map((s: { name: string }) => s.name);
          if (
            affected.length &&
            !confirm(
              "Draft access will block " +
                affected.length +
                " steps in " +
                p.repo +
                " including pending work.\n" +
                affected.join("\n") +
                "\nSave this restriction?",
            )
          )
            return;
          if (
            autoPublish &&
            !p.autoPublish &&
            !confirm(
              "Open draft PRs in " +
                p.repo +
                " without your approval? Each change must still pass the workflow's tests. A new branch can start repository CI with access to secrets.",
            )
          )
            return;
          if (
            branchPush === "auto" &&
            p.branchPush !== 2 &&
            !confirm(
              "Push tested changes to pull request branches in " +
                p.repo +
                " without your approval? Each push can start repository CI with access to secrets. One pull request receives at most 3 fixes.",
            )
          )
            return;
          send(
            "projects/drafts",
            {
              repo: p.repo,
              version: p.draftVersion,
              all: mode === "all",
              paths: dirs,
              autoPublish,
              automation,
              branchPush,
            },
            () => {},
          );
        }}
      >
        <Field label="Files">
          <select
            aria-label="Project draft permission"
            value={mode}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="none">Read only</option>
            <option value="limit">Selected directories</option>
            <option value="all">
              {paths === null && !p.draftVersion
                ? "All files (legacy setting)"
                : "All files"}
            </option>
          </select>
        </Field>
        {mode === "limit" && (
          <Field label="Directories">
            <input
              required
              name="dirs"
              aria-label="Allowed directories"
              placeholder="src/, tests/"
              defaultValue={paths?.join(", ")}
            />
          </Field>
        )}
        <Field label="Draft PRs">
          <select
            name="publishing"
            title="After the tests pass"
            defaultValue={p.autoPublish ? "auto" : "ask"}
          >
            <option value="ask">Ask me first</option>
            <option value="auto">Open after tests pass</option>
          </select>
        </Field>
        <Field label="PR branch">
          <select
            name="branchPush"
            title="Pushes to the pull request's own branch"
            defaultValue={["off", "ask", "auto"][p.branchPush ?? 0]}
          >
            <option value="off">No pushes</option>
            <option value="ask">Ask me before a push</option>
            <option value="auto">Push after tests pass</option>
          </select>
        </Field>
        <label className="check">
          <input
            type="checkbox"
            name="automation"
            defaultChecked={!!p.automation}
          />
          May change GitHub Actions files
        </label>
        {changed && (
          <>
            <p>
              Each agent is still limited to its own access. Revoking access
              also blocks pending drafts. GitHub Actions files can use
              repository secrets. Only people merge.
            </p>
            <button className="primary" disabled={busy}>
              Save draft access
            </button>
          </>
        )}
      </form>
    </Settings>
  );
}

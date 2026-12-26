import { useState } from "react";
import type { AgentProps } from "./Agents";
export type ProjectAccess = { draftPaths: string | null; draftVersion: number };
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
  return (
    <details>
      <summary>
        Draft access ·{" "}
        {paths === null
          ? p.draftVersion
            ? "Supported files"
            : "Supported files (legacy setting)"
          : paths.length
            ? paths.join(", ")
            : "Read only"}
      </summary>
      <form
        className="scopeForm"
        onSubmit={(e) => {
          e.preventDefault();
          const dirs = String(new FormData(e.currentTarget).get("dirs") ?? "")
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
                    (s: { agent: string; path: string }) =>
                      s.agent === "write" &&
                      !dirs.some((d) => s.path.startsWith(d)),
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
          send(
            "projects/drafts",
            {
              repo: p.repo,
              version: p.draftVersion,
              all: mode === "all",
              paths: dirs,
            },
            () => {},
          );
        }}
      >
        <label>
          Project draft permission
          <select value={mode} onChange={(e) => choose(e.target.value)}>
            <option value="none">Read only</option>
            <option value="limit">Selected directories</option>
            <option value="all">All supported source files</option>
          </select>
        </label>
        {mode === "limit" && (
          <label>
            Allowed directories{" "}
            <input
              required
              name="dirs"
              placeholder="src/, tests/"
              defaultValue={paths?.join(", ")}
            />
          </label>
        )}
        <small>
          Each agent is still limited to its own directories. Revoking access
          also blocks pending drafts. Publishing requires separate approval.
        </small>
        <button disabled={busy}>Save draft access</button>
      </form>
    </details>
  );
}

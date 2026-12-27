import { useState } from "react";
import type { AgentProps } from "./Agents";
import { FoldedStop } from "./Stop";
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
  return (
    <FoldedStop
      title="Draft access"
      tone={paths?.length === 0 ? "off" : "on"}
      detail={
        <>
          <span>
            {paths === null
              ? p.draftVersion
                ? "All files"
                : "All files (legacy setting)"
              : paths.length
                ? paths.join(", ")
                : "Read only"}
          </span>
          {!!p.autoPublish && <span>Opens draft PRs automatically</span>}
          {!!p.branchPush && (
            <span>
              {p.branchPush === 2
                ? "Pushes to PR branches automatically"
                : "Pushes to PR branches after approval"}
            </span>
          )}
        </>
      }
    >
      <form
        className="stopForm"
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
        <label>
          Project draft permission
          <select value={mode} onChange={(e) => choose(e.target.value)}>
            <option value="none">Read only</option>
            <option value="limit">Selected directories</option>
            <option value="all">All files</option>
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
        <label>
          Draft PRs, after the tests pass
          <select
            name="publishing"
            defaultValue={p.autoPublish ? "auto" : "ask"}
          >
            <option value="ask">Wait for my approval</option>
            <option value="auto">Open the draft PR automatically</option>
          </select>
        </label>
        <label>
          Pushes to the pull request&apos;s own branch
          <select
            name="branchPush"
            defaultValue={["off", "ask", "auto"][p.branchPush ?? 0]}
          >
            <option value="off">Not allowed</option>
            <option value="ask">Wait for my approval</option>
            <option value="auto">Push after the tests pass</option>
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            name="automation"
            defaultChecked={!!p.automation}
          />{" "}
          Allow changes to GitHub Actions files
        </label>
        <p>
          Each agent is still limited to its own access. Revoking access also
          blocks pending drafts. GitHub Actions files can use repository
          secrets. Only people merge.
        </p>
        <button className="primary" disabled={busy}>
          Save draft access
        </button>
      </form>
    </FoldedStop>
  );
}

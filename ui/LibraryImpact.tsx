import { useEffect, useId, useState, type ReactNode } from "react";
import "./library-impact.css";

export type Impact = {
  projects: {
    repo: string;
    version: number;
    steps: string[];
    trials: string[];
  }[];
  warnings: string[];
  active: number;
  profiles: string[];
  lists?: [string[], string[]];
  /** Settings that change. A new one has nothing before. */
  fields?: { label: string; before: string | null; after: string | null }[];
};

const count = (n: number, one: string, many = one + "s") =>
  n + " " + (n === 1 ? one : many);

/**
 * Review of what saving a shared definition changes. Presentational only:
 * the caller supplies the impact and performs the save in `onApply`.
 */
export function LibraryImpact({
  title,
  repo,
  kind,
  together,
  workflow,
  impact,
  busy,
  onApply,
  onCancel,
  children,
}: {
  title: string;
  repo?: string | null;
  kind?: string;
  together?: number;
  workflow?: { version: number; steps: number };
  impact: Impact;
  busy: boolean;
  onApply: (acknowledge: boolean) => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const heading = useId();
  const [understood, agree] = useState(false);
  const critical = impact.warnings.length > 0;
  const warned = impact.warnings.join("\n");
  useEffect(() => agree(false), [warned]);

  const trials = impact.projects.reduce((n, p) => n + p.trials.length, 0);
  const blocked = busy || (critical && !understood);
  return (
    <form
      className="impact"
      aria-labelledby={heading}
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked) onApply(critical && understood);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <h2 id={heading}>{title}</h2>
      <p className="impactLead">
        {repo && <span className="impactScope">{repo}</span>}
        {together
          ? "Saves all " + together + " changes together."
          : kind === "project" || kind === "createProject"
            ? null
            : workflow
              ? (workflow.version === 1 ? "Creates" : "Saves") +
                " workflow v" +
                workflow.version +
                " with " +
                count(workflow.steps, "step") +
                "."
              : impact.projects.length
                ? "Updates " + count(impact.projects.length, "workflow") + "."
                : "No saved workflow uses this definition."}
        {trials > 0 &&
          " The first run of " +
            count(trials, "step") +
            " waits for your review before continuing."}
      </p>
      {children && <div className="impactChange">{children}</div>}
      {impact.projects.length > 0 && (
        <section className="impactPart">
          <h3>Workflows that change</h3>
          <ul className="impactProjects">
            {impact.projects.map((project) => {
              const extra = project.trials.filter(
                (name) => !project.steps.includes(name),
              );
              return (
                <li key={project.repo}>
                  <div className="impactRepo">
                    <b>{project.repo}</b>
                    <small>New workflow v{project.version}</small>
                  </div>
                  <ul>
                    {[...project.steps, ...extra].map((name, n) => (
                      <li key={n}>
                        {name}
                        {project.trials.includes(name) && (
                          <small> · New first result required</small>
                        )}
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {impact.profiles.length > 0 && (
        <section className="impactPart">
          <h3>Saved steps that change</h3>
          <ul>
            {impact.profiles.map((name, n) => (
              <li key={n}>{name}</li>
            ))}
          </ul>
        </section>
      )}
      {impact.projects.length > 0 && (
        <section className="impactPart">
          <h3>Runs in progress</h3>
          <p>
            {impact.active
              ? count(impact.active, "run") +
                " in progress " +
                (impact.active === 1 ? "keeps" : "keep") +
                " the settings " +
                (impact.active === 1 ? "it" : "they") +
                " started with."
              : "No runs are in progress."}
          </p>
        </section>
      )}
      <div className="impactConfirm">
        {critical && (
          <section
            className="impactPart impactWarn"
            aria-label="Warnings"
            tabIndex={0}
          >
            <h3>Needs your attention</h3>
            <ul id={heading + "-warnings"}>
              {impact.warnings.map((warning, n) => (
                <li key={n}>{warning}</li>
              ))}
            </ul>
          </section>
        )}
        {critical && (
          <label className="impactAgree">
            <input
              type="checkbox"
              checked={understood}
              aria-describedby={heading + "-warnings"}
              disabled={busy}
              onChange={(e) => agree(e.target.checked)}
            />
            I understand the change
          </label>
        )}
        <div className="impactActions">
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button className="primary" disabled={blocked}>
            {together ? "Save " + together + " changes" : "Apply changes"}
          </button>
        </div>
      </div>
    </form>
  );
}

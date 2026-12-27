import { activeText, trialsText, type Impact } from "./LibraryImpact";
import type { Graph } from "./Workflow";

/** The names of the saved steps that this draft leaves out. */
function removed(flow: Graph, impact: Impact) {
  const names = new Set(flow.steps.map((step) => step.name));
  return (impact.projects[0]?.steps ?? [])
    .filter((line) => line.startsWith("Remove ") && !names.has(line))
    .map((line) => line.slice("Remove ".length));
}

/** What the map of a draft cannot show about saving it. */
export function WorkflowNotes({
  flow,
  version,
  impact,
  reason,
}: {
  flow: Graph;
  /** The saved version that the draft replaces, or 0. */
  version: number;
  impact: Impact;
  /** Why this change is approved on its own. */
  reason?: string | null;
}) {
  const single = (line: string) =>
    flow.steps.some((step) => line.startsWith(step.name + " · "));
  const gone = removed(flow, impact);
  const trials = impact.projects[0]?.trials.length ?? 0;
  const general = [
    // In a first workflow every step is new, so the reason says nothing.
    ...(version && reason ? [reason] : []),
    ...(gone.length ? ["Removes " + gone.join(", ") + "."] : []),
    ...impact.warnings.filter((w) => w !== reason && !single(w)),
  ];
  // The routes that changed, and what single steps do.
  const steps = [
    ...(version ? (impact.projects[0]?.steps ?? []) : []),
    ...impact.warnings,
  ].filter(single);
  return (
    <div className="paNotes" role="group" aria-label="Before you save">
      {general.length > 0 && (
        <ul>
          {general.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      {trials > 0 && <p>{trialsText(trials)}</p>}
      {impact.active > 0 && <p>{activeText(impact.active)}</p>}
      {steps.length > 0 && (
        <details>
          <summary>
            {steps.length} {steps.length === 1 ? "note" : "notes"} about single
            steps
          </summary>
          <ul>
            {steps.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

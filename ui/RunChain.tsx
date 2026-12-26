import "./run-chain.css";

type ChainRun = {
  id: number;
  parent: number | null;
  repo: string;
  number: number;
  sha: string | null;
  version: number | null;
  step: string | null;
  label: string | null;
  state: string;
  answer: number | null;
  trialAnswer?: number | null;
};

/** Same trigger: a step run of the same repository, PR, commit and workflow version. */
function linked(a: ChainRun, b: ChainRun) {
  return (
    !!b.step &&
    b.version !== null &&
    a.repo === b.repo &&
    a.number === b.number &&
    a.sha === b.sha &&
    a.version === b.version
  );
}

function chain(runs: ChainRun[], current: ChainRun) {
  const rows = [current];
  const seen = new Set([current.id]);
  let cut = false;
  for (let run = current; run.parent !== null;) {
    const parent = runs.find((r) => r.id === run.parent);
    if (!parent || seen.has(parent.id) || !linked(current, parent)) {
      cut = !parent;
      break;
    }
    seen.add(parent.id);
    rows.unshift(parent);
    run = parent;
  }
  for (let run = current; ;) {
    const child = runs
      .filter(
        (r) => r.parent === run.id && !seen.has(r.id) && linked(current, r),
      )
      .sort((a, b) => a.id - b.id)[0];
    if (!child) break;
    seen.add(child.id);
    rows.push(child);
    run = child;
  }
  return { rows, cut };
}

function outcome(run: ChainRun) {
  if (run.answer !== null) return run.answer ? "Yes" : "No";
  if (
    run.state === "Trial ready" &&
    run.trialAnswer !== null &&
    run.trialAnswer !== undefined
  )
    return "Trial ready";
  return run.state;
}

export function RunChain({
  runs,
  current,
  select,
}: {
  runs: ChainRun[];
  current: ChainRun;
  select: (id: number) => void;
}) {
  if (!current.step || current.version === null) return null;
  const { rows, cut } = chain(runs, current);
  if (rows.length < 2 && !cut) return null;
  const total = new Map<string, number>();
  for (const run of rows) total.set(run.step!, (total.get(run.step!) ?? 0) + 1);
  const count = new Map<string, number>();
  return (
    <div className="runChain" role="group" aria-label="Workflow chain">
      <h4>Workflow v{current.version} chain</h4>
      {cut && <p className="rcNote">Earlier runs are no longer listed.</p>}
      <ol>
        {rows.map((run) => {
          const attempt = (count.get(run.step!) ?? 0) + 1;
          count.set(run.step!, attempt);
          const result = outcome(run);
          return (
            <li key={run.id}>
              <button
                className="rcRow"
                aria-current={run.id === current.id ? "true" : undefined}
                onClick={() => select(run.id)}
              >
                <i className={run.state} />
                <b>{run.label || "Step"}</b>
                <span data-result={result}>{result}</span>
                <small className="rcMeta">
                  {total.get(run.step!)! > 1 && "Attempt " + attempt + " · "}
                  Run #{run.id}
                </small>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// What Assistant can do on the computer itself while no job of a project can
// start there. It cannot open where the jobs run, so the computer says what
// would help, and somebody approves that.
import type { Snapshot } from "./app";
import { Repair, splitRepair, useEntries } from "./Activity";
import { waysOf, type Computer } from "./Computers";
import { SaveState, useSaving, type Send } from "./saving";

type Project = Snapshot["projects"][number];

export function OutsideHelp({
  project: p,
  computer,
  busy,
  send,
}: {
  project: Project;
  computer?: Computer;
  busy: boolean;
  send: Send;
}) {
  const [saved, save] = useSaving(send);
  const helped: { state: string; report: string | null } | undefined = p.helped
    ? JSON.parse(p.helped)
    : undefined;
  const running = helped?.state === "running";
  const { entries } = useEntries(
    running
      ? "/api/v1/projects/way/steps?repo=" + encodeURIComponent(p.repo)
      : undefined,
    running,
    1000,
  );
  const ways = (computer && waysOf(computer)) || [];
  const id = p.choice ? JSON.parse(p.choice).way : ways[0]?.id;
  const way = ways.find((w) => w.id === id);
  if (running) {
    const { repair } = splitRepair(entries);
    return (
      <div className="outsideHelp" role="group" aria-label="Work outside">
        {repair && <Repair {...repair} active />}
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void save("projects/outside/stop", { repo: p.repo }, () => {})
          }
        >
          Stop Assistant
        </button>
        <SaveState saved={saved} />
      </div>
    );
  }
  if (!way?.problem)
    // A test that came later says more.
    return helped?.state === "solved" && !p.tried ? (
      <p className="outsideDone" role="status">
        Repaired by Assistant. {helped.report}
      </p>
    ) : null;
  const can = ways.some((w) => w.outside && w.id !== id && !w.problem);
  if (!way.remedy || !p.outside || !can) return null;
  return (
    <section className="outsideHelp ask" aria-label="Plan">
      <h4>Assistant asks to repair this on {computer!.name}, once</h4>
      <p>{way.remedy}</p>
      <small>
        It works directly on {computer!.name} until it is done, with the account
        of that computer's user. It can reach their files, keys and sign-ins
        there.
      </small>
      {helped && helped.state !== "solved" && (
        <p role="alert">Last time: {helped.report}</p>
      )}
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() =>
          void save(
            "projects/outside/start",
            { repo: p.repo, plan: way.remedy },
            () => {},
          )
        }
      >
        Allow once
      </button>
      <SaveState saved={saved} />
    </section>
  );
}

import { Output, useLive } from "./Activity";

/** What the computer says about the surroundings of a job, in its own words. */
type Look = {
  title: string;
  facts: { name: string; value: string; live: boolean }[];
  parts: {
    id: string;
    name: string;
    about: string;
    state: string;
    log: string;
  }[];
} | null;

/** Follows the job while it is active. The last look stays. */
export function Look({ id, active }: { id: number; active: boolean }) {
  const { value: look, error } = useLive<Look>(
    "/api/v1/runs/" + id + "/look",
    active,
    null,
  );
  if (error && !look)
    return <p role="alert">Could not load where the job runs.</p>;
  if (!look) return null;
  const facts = look.facts.filter((f) => active || !f.live);
  return (
    <section className="runData" aria-label={look.title}>
      <h3>{look.title}</h3>
      <dl>
        {facts.map((f) => (
          <div key={f.name}>
            <dt>{f.name}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>
      {look.parts.length > 0 && (
        <div className="agentActivity">
          <ol aria-label="Started by the job">
            {look.parts.map((p) => (
              <li key={p.id}>
                <details>
                  <summary>
                    <code>
                      {p.name} · {p.about}
                    </code>
                    <span>{p.state}</span>
                  </summary>
                  <Output text={p.log || "No output"} live={active} />
                </details>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

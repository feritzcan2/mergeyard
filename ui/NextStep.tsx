/** The step that an answer leads to. Null is the end of the workflow. */
type Step = { name: string; joins: boolean } | null;
/** Where both answers of a run lead. Null when it is not known. */
export type Next = { yes: Step; no: Step } | null;

const words = (to: Step) =>
  !to
    ? "The workflow ends"
    : to.joins
      ? to.name + ", after the other branches"
      : to.name;

/** Says what happens after each answer, before someone gives it. */
export function NextStep({
  next,
  ways,
}: {
  /** Missing while it is read. The lines keep their place meanwhile. */
  next?: Next;
  ways: [label: string, yes: boolean][];
}) {
  if (next === null) return null;
  return (
    <dl className="runNext" aria-label="What follows">
      {ways.map(([label, yes]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <span aria-hidden="true">→ </span>
            {next ? words(yes ? next.yes : next.no) : "…"}
          </dd>
        </div>
      ))}
    </dl>
  );
}

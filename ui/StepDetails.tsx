import { OnlyGit } from "./GitSource";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Markdown } from "./Markdown";
import { describeAgentModel, modelName, usedModel } from "./model";
import type { AgentModel } from "./model";
import { answers, quoted } from "./steps";
import {
  kindOf,
  pushesTo,
  recipientOf,
  rulesText,
  serves,
  startOf,
  worksOnText,
  type Graph,
  type Step,
} from "./Workflow";
import "./step-details.css";

/** Label and value. A row without a value is left out. */
export type Fact = [label: string, value: ReactNode];

type Props = {
  graph: Graph;
  step: Step;
  /** The step where the branches around this one meet. */
  join?: string;
  /** The agent of the step, or why there is none. */
  agent: { name: string; version?: number; config: AgentModel } | string;
  /** How and where the project’s jobs run. */
  place: string;
  /** The repository's default branch, once GitHub named it. */
  branch?: string | null;
  problem?: string;
  actions: ReactNode;
  /** What the project's settings add to this step. */
  extra?: Fact[];
  access?: string[];
  children?: ReactNode;
};

/** What a step does and when it passes come first. Where it runs, what it may
 * reach and its agent's settings wait behind one line each. */
export function StepDetails({
  graph,
  step,
  join,
  agent,
  place,
  branch,
  problem,
  actions,
  extra = [],
  access = [],
  children,
}: Props) {
  const name = (id: string) =>
    graph.steps.find((s) => s.id === id)?.name ?? "Unavailable step · " + id;
  const ai = step.type === "read" || step.type === "write";
  const reach = serves(graph, step.id);
  const known = typeof agent === "string" ? undefined : agent;
  const used = known && usedModel(known.config);
  const worksOn =
    (step.type === "read" || step.type === "define") &&
    worksOnText(graph, step, branch);
  const onlyGit = useContext(OnlyGit);
  const pushes =
    step.type === "write" && pushesTo(step, reach, branch, onlyGit);
  const passes = answers(step).yes + " when";
  const text = step.instructions?.trim();
  const outputs = Object.entries(step.outputs ?? {});
  const includes = quoted(graph.steps, step, !!reach.requests && !reach.pulls);
  const inputs = ai ? step.inputs : [];

  const main: Fact[] = [
    ...extra,
    ["Recipient", step.recipient && <p>{recipientOf(step.recipient)}</p>],
    [passes, step.condition && <p>{rulesText(step, graph.steps)}</p>],
    [passes, ai && step.criteria?.trim() && <p>{step.criteria}</p>],
    [
      step.type === "command"
        ? "Command"
        : step.type === "deployment"
          ? "Environment"
          : step.type === "approval"
            ? "Question"
            : step.type === "notify"
              ? "Message"
              : "Task",
      text &&
        (step.type === "command" ? (
          <pre>{text}</pre>
        ) : ai || step.type === "define" ? (
          <Task key={step.id} text={text} />
        ) : (
          <p>{text}</p>
        )),
    ],
    [
      "Answer",
      step.reply &&
        (step.reply.type === "text" ? (
          <p>In their own words</p>
        ) : (
          <p>One of: {step.reply.choices.join(", ")}</p>
        )),
    ],
    [
      "Includes",
      (step.type === "notify" || step.type === "approval") &&
        (includes.length
          ? "What " +
            includes.map((s) => "“" + s.name + "”").join(", ") +
            " says about the result"
          : step.onlyText && "Only its own text"),
    ],
    ["Wait", step.type === "wait" && (step.delayMinutes ?? 0) + " minutes"],
    [
      "Check",
      step.check &&
        "every " +
          step.check.interval +
          " min, for up to " +
          step.check.timeout +
          " min",
    ],
    [
      "Subflow",
      step.subflow && step.subflow.name + " · v" + step.subflow.version,
    ],
    [
      "Branches",
      step.join &&
        !!step.branches?.length &&
        step.branches.map(name).join(", "),
    ],
    [
      "Join",
      step.join &&
        !!step.branches?.length &&
        "“" + name(step.join) + "” starts after all branches finish.",
    ],
    ["Branch joins", join && name(join)],
  ];
  const data: Fact[] =
    inputs?.length || outputs.length
      ? [
          [
            "Inputs",
            inputs?.length
              ? inputs.map((id) => <p key={id}>{name(id)}</p>)
              : "None selected",
          ],
          // Only a reviewing agent can declare outputs.
          [
            "Outputs",
            step.type === "read" &&
              (outputs.length
                ? outputs.map(([key, type]) => (
                    <p key={key}>
                      <code>{key}</code> · {type}
                    </p>
                  ))
                : "None selected"),
          ],
        ]
      : [];

  return (
    <>
      <h3>{step.name}</h3>
      <p className="sdKind">
        {[
          kindOf(step, reach),
          ai && (known?.name ?? String(agent)),
          ai && used && modelName(used.model, used.provider),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {problem && <p role="alert">{problem}</p>}
      <div className="sdActions">{actions}</div>
      <Facts rows={main} className="sdMain" />
      {data.length > 0 ? (
        <Facts rows={data} className="sdMain sdData" />
      ) : (
        ai && <p className="sdNone">No inputs or outputs selected</p>
      )}
      {children}
      <div className="sdMore">
        <Fold
          title="Where it runs"
          brief={[ai && place.split(" · ")[0], pushes || worksOn]}
          rows={[
            ["Runs on", ai && place],
            ["Runs alone", step.exclusive && "On its computer"],
            ["Works on", worksOn],
            [
              "Starts from",
              step.type === "write" && startOf(step, reach, branch),
            ],
            ["Pushes to", pushes],
            [
              "Limits",
              step.type === "write" &&
                (step.timeLimit ?? 180) +
                  " minutes" +
                  (step.tokenLimit
                    ? " · " +
                      step.tokenLimit.toLocaleString("en") +
                      " model tokens"
                    : ""),
            ],
          ]}
        />
        <Fold
          title="Access"
          // The second line of an agent says what it may publish.
          brief={[(ai && access[1]) || access[0]]}
          rows={access.map((line) => ["", line])}
        />
        <Fold
          title={ai ? "Agent details" : "Saved step"}
          brief={[
            known?.version && ai && "v" + known.version,
            ai && known && describeAgentModel(known.config),
            !ai && step.origin?.name,
          ]}
          rows={[
            [
              "Agent",
              ai &&
                known &&
                [
                  known.name,
                  known.version && "v" + known.version,
                  describeAgentModel(known.config),
                ]
                  .filter(Boolean)
                  .join(" · "),
            ],
            [
              "Saved step",
              step.origin &&
                (step.origin.linked ? "Linked to " : "Copied from ") +
                  step.origin.name +
                  " · v" +
                  step.origin.version,
            ],
          ]}
        />
      </div>
    </>
  );
}

export function Facts({
  rows,
  className,
}: {
  rows: Fact[];
  className?: string;
}) {
  const shown = rows.filter((row) => row[1]);
  return shown.length ? (
    <dl className={className}>
      {shown.map(([label, value], n) => (
        <div key={label + n}>
          {label && <dt>{label}</dt>}
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  ) : null;
}

/** One line that says the essential and opens the rest. */
function Fold({
  title,
  brief,
  rows,
}: {
  title: string;
  brief: ReactNode[];
  rows: Fact[];
}) {
  if (!rows.some((row) => row[1])) return null;
  return (
    <details>
      <summary>
        <span>{title}</span>
        <small>{brief.filter(Boolean).join(" · ")}</small>
      </summary>
      <Facts rows={rows} className="sdRows" />
    </details>
  );
}

/** The instructions of an agent. A long text starts with its first lines. */
function Task({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [text, open]);
  return (
    <>
      <div
        ref={box}
        className={"sdTask" + (open ? "" : " short") + (long ? " long" : "")}
      >
        <Markdown text={text} />
      </div>
      {long && (
        <button
          className="sdToggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show full task"}
        </button>
      )}
    </>
  );
}

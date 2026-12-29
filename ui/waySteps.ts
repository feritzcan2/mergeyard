import type { AgentProvider } from "./model";

/** What is known about running the jobs of a project in one way. */
export type Facts = {
  /** The computer is there and has no problem with this way. */
  able: boolean;
  /** The agents that the project uses, where its jobs run. It is unknown until
   * a test has looked there. */
  agents: { id: AgentProvider; state: "ready" | "lacks" | "unknown" }[];
  /** There is something to set about this way. */
  fields: boolean;
  /** Assistant or a person has decided about these settings. */
  settled: boolean;
  /** The page shows something that is not saved yet, and whether a person has
   * entered it. */
  draft?: "way" | "entries";
  /** A failed test is solved once the computer lost the problem it had then. */
  test?: "running" | "passed" | "failed" | "solved";
  /** Assistant works, or its suggestion waits for a decision. */
  assistant?: boolean;
};
export type StepId = "computer" | AgentProvider | "assistant" | "test";
export type WayStep = { id: StepId; state: "done" | "now" | "later" };

/** What is left to do, in the order in which it is shown. Only one step is the
 * next one. Without a next step the jobs are ready to run. */
export function waySteps(f: Facts): WayStep[] {
  const settled = f.settled || f.draft === "entries";
  const signedIn = f.agents.every((a) => a.state === "ready");
  const done = new Map<StepId, boolean>([
    ["computer", f.able],
    ...f.agents.map((a): [StepId, boolean] => [a.id, a.state === "ready"]),
  ]);
  if (f.fields || f.assistant) done.set("assistant", settled);
  // Without a sign-in it does not say that the jobs work.
  if (f.fields || f.draft || f.test)
    done.set("test", f.test === "passed" && !f.draft && signedIn);

  const now = next(f, settled);
  return [...done].map(([id, isDone]) => ({
    id,
    state: id === now ? "now" : isDone ? "done" : "later",
  }));
}
function next(f: Facts, settled: boolean): StepId | undefined {
  if (!f.able) return "computer";
  // What it does or suggests can change every other step.
  if (f.assistant) return "assistant";
  if (f.test === "running" && !f.draft) return "test";
  const lacks = f.agents.find((a) => a.state === "lacks");
  if (lacks) return lacks.id;
  if (f.draft === "entries") return "test";
  // Only a test can say whether an agent is signed in there.
  const unknown = f.agents.some((a) => a.state === "unknown");
  const open = f.test === "failed" || f.test === "solved" || unknown;
  if (!f.draft && open) return "test";
  if (f.fields && !settled) return "assistant";
  return f.draft || (f.fields && f.test !== "passed") ? "test" : undefined;
}

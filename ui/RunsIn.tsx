import { feedVariables } from "./Feeds";
import { useEffect, useState } from "react";
import { Steps, useEntries } from "./Activity";
import type { Snapshot } from "./app";
import { Dots } from "./Dots";
import { AgentSignIn } from "./AgentSignIn";
import { isOnline, waysOf, type Computer, type Way } from "./Computers";
import { Field } from "./Field";
import { OutsideHelp, testPlan } from "./OutsideHelp";
import { agentProviders, type AgentProvider } from "./model";
import { SaveState, useSaving, type Saved, type Send } from "./saving";
import { hasSign, WaySign } from "./WaySign";

type Project = Snapshot["projects"][number];
/** Opens the conversation with Assistant, and sends it a message. */
export type Assist = (message?: string) => void;
/** What Assistant does for this project now. */
export type AssistantState = "working" | "suggests";
type Choice = { way: string; settings: Record<string, string> };
export type Tried = {
  state: "running" | "passed" | "failed";
  detail: string;
  /** Once it has ended. */
  id?: string;
  /** Assistant suggested these settings. They count once they pass. */
  suggested?: object;
  /** What Assistant could do on the computer about a failed test. */
  remedy?: string;
  agents?: { id: AgentProvider; signedOut: boolean; signedIn?: boolean }[];
};

export const triedOf = (p?: Project): Tried | undefined =>
  p?.tried ? JSON.parse(p.tried) : undefined;
/** What a failed test means for the jobs. */
export const failedTest = (tried: Tried) =>
  (tried.suggested
    ? "The suggested settings failed their test, so the earlier ones stay. "
    : "The test failed. ") + tried.detail;
export const choiceOf = (p?: Project): Choice | undefined =>
  p?.choice ? JSON.parse(p.choice) : undefined;
const same = (a: Choice, b: Choice) =>
  a.way === b.way &&
  JSON.stringify(Object.entries(a.settings).sort()) ===
    JSON.stringify(Object.entries(b.settings).sort());

/** Only a switch that is not as it starts has a value. */
const isOn = (way: Way | undefined, id: string, choice: Choice) =>
  choice.settings[id]
    ? choice.settings[id] === "on"
    : !!way?.fields.find((f) => f.id === id)?.on;

/** How the jobs of a project run on its computer. The computer says which ways
 *  it has and what there is to choose. */
export function RunsIn({
  project: p,
  snapshot,
  computer,
  busy,
  send,
  assist,
  assistant,
  suggestion,
}: {
  project: Project;
  snapshot: Snapshot;
  computer: Computer;
  busy: boolean;
  send: Send;
  assist: Assist;
  assistant?: AssistantState;
  /** Takes the place where a suggestion for this page shows. */
  suggestion?: (place: HTMLElement | null) => void;
}) {
  const [saved, save] = useSaving(send);
  const [draft, setDraft] = useState<Choice>();
  const [helper, setHelper] = useState<boolean>();
  // Settings that were saved elsewhere, such as by Assistant, end the draft.
  useEffect(() => {
    setDraft(undefined);
    setHelper(undefined);
  }, [p.choice]);
  const ways = waysOf(computer);
  const chosen = choiceOf(p);
  // It takes a moment after the computer has connected.
  if (!ways && !computer.way && isOnline(snapshot, computer.id))
    return (
      <div
        className="ways waysLoading"
        role="status"
        aria-label={"Loading how " + computer.name + " can run jobs"}
      >
        {[0, 1].map((n) => (
          <div className="wayCard" key={n}>
            <i />
            <b />
            <span />
          </div>
        ))}
      </div>
    );
  // An earlier program has no choice, and it says nothing about it.
  if (!ways?.length || (ways.length === 1 && !ways[0].fields.length && !chosen))
    return null;
  const now = chosen ?? { way: ways[0].id, settings: {} };
  const shown = draft ?? now;
  const way = ways.find((w) => w.id === shown.way);
  const tried = triedOf(p);
  const online = isOnline(snapshot, computer.id);
  const changed = !chosen ? !!draft : !same(shown, now);
  const running = tried?.state === "running";
  const set = (id: string, value: string) => {
    const { [id]: _, ...settings } = shown.settings;
    if (value.trim()) settings[id] = value;
    setDraft({ ...shown, settings });
  };
  // Until these settings are saved for the first time, Assistant is the first
  // choice. It stays there afterwards.
  const ready = chosen?.way === shown.way;
  const offers = !!way?.fields.length;
  const helped = offers && (helper ?? !ready);
  const fields = (helped ? [] : (way?.fields ?? [])).filter(
    (f) => !f.when || isOn(way, f.when, shown),
  );
  const suggested = !!tried?.suggested;
  const curable = !!testPlan(p, computer);
  const outside = (
    <OutsideHelp project={p} computer={computer} busy={busy} send={send} />
  );
  const closed = tried?.agents?.filter((a) => a.signedOut) ?? [];
  return (
    <>
      <form
        aria-label={"How jobs of " + p.repo + " run"}
        onSubmit={(e) => {
          e.preventDefault();
          void save("projects/way", { repo: p.repo, choice: shown }, () =>
            setDraft(undefined),
          );
        }}
      >
        <div
          className="ways"
          role="radiogroup"
          aria-label={"Way to run jobs of " + p.repo}
        >
          {ways.map((w) => {
            const recommended = w.recommended && ways.length > 1;
            return (
              <label
                className={recommended ? "wayCard recommended" : "wayCard"}
                key={w.id}
              >
                <input
                  type="radio"
                  name="way"
                  disabled={busy}
                  checked={w.id === shown.way}
                  // What was entered for the saved way comes back with it.
                  onChange={() =>
                    setDraft(
                      w.id === now.way ? now : { way: w.id, settings: {} },
                    )
                  }
                />
                <b>
                  {hasSign(w.sign) && <WaySign />}
                  {w.title || w.name}
                </b>
                {recommended && <em>Recommended</em>}
                <span>{w.about}</span>
              </label>
            );
          })}
        </div>
        <SaveState saved={saved} />
        {suggestion && (
          <section className="waySuggestion" aria-label="Suggestion">
            <h4>Assistant suggests new settings</h4>
            <div ref={suggestion} />
          </section>
        )}
        {!way && (
          <p className="bad">
            {computer.name} cannot run jobs in the way that this project chose.
            Work waits until you choose another one.
          </p>
        )}
        {way?.problem && (
          <p className="bad" role="status">
            {way.problem} Work waits until then.
          </p>
        )}
        {!changed && !curable && outside}
        {way && offers && (
          <div
            className="waySetup"
            role="radiogroup"
            aria-label={"Set up " + (way.title || way.name)}
          >
            {(
              [
                [true, "Set up with Assistant"],
                [false, "Set up yourself"],
              ] as const
            ).map(([value, name]) => (
              <label key={name}>
                <input
                  type="radio"
                  name="setup"
                  checked={helped === value}
                  onChange={() => setHelper(value)}
                />
                {name}
              </label>
            ))}
          </div>
        )}
        {way && helped && (
          <div className="wayHelp">
            <p>
              Assistant looks at the project and finds out what its build and
              tests need. Then it suggests{" "}
              {way.fields
                .filter((f) => !f.when && !f.on)
                .map((f) => f.name)
                .join(", ")}
              . You approve the suggestion, and MergeYard tests it before any
              job uses it.
            </p>
            {suggestion ? null : assistant ? (
              <div className="wayState">
                <p role="status">
                  {assistant === "working" ? (
                    <>
                      Assistant is working <Dots />
                    </>
                  ) : (
                    "Assistant has a suggestion for you."
                  )}
                </p>
                <button type="button" onClick={() => assist()}>
                  {assistant === "working"
                    ? "Show conversation"
                    : "Show suggestion"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={busy || !online || !!way.problem || running}
                onClick={() =>
                  assist(
                    (ready ? "Check and improve" : "Set up") +
                      ` how the jobs of this project run in “${way.title || way.name}” (${way.id}). Look at the project first and find out what its build and tests need. Then suggest all settings.`,
                  )
                }
              >
                {ready ? "Let Assistant check it" : "Start with Assistant"}
              </button>
            )}
            {!online && (
              <p className="bad">
                {computer.name} is offline. Start MergeYard there first.
              </p>
            )}
          </div>
        )}
        {fields.map((f) =>
          f.kind === "switch" ? (
            <div className="wayField" key={f.id}>
              <label className="check">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={isOn(way, f.id, shown)}
                  onChange={(e) =>
                    set(
                      f.id,
                      e.target.checked === !!f.on ? "" : f.on ? "off" : "on",
                    )
                  }
                />
                {f.name}
              </label>
              {f.about && <p>{f.about}</p>}
              {f.clear &&
                ready &&
                isOn(way, f.id, chosen) &&
                isOn(way, f.id, shown) && (
                  <Clear
                    label={f.clear}
                    question={`${f.clear}? This is for ${p.repo} on ${computer.name}.`}
                    body={{ repo: p.repo, field: f.id }}
                    disabled={busy || !online}
                    send={send}
                  />
                )}
            </div>
          ) : (
            <div className="wayField" key={f.id}>
              <Field label={f.name} saved={undefined}>
                {f.kind === "lines" ? (
                  <textarea
                    className="wayLines"
                    aria-label={f.name}
                    disabled={busy}
                    rows={4}
                    maxLength={8000}
                    value={shown.settings[f.id] ?? ""}
                    placeholder={f.example}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => set(f.id, e.target.value)}
                  />
                ) : (
                  <input
                    aria-label={f.name}
                    disabled={busy}
                    value={shown.settings[f.id] ?? ""}
                    placeholder={f.example}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => set(f.id, e.target.value)}
                  />
                )}
              </Field>
              {f.about && <p>{f.about}</p>}
            </div>
          ),
        )}
        {changed && !helped && (
          <button className="primary" disabled={busy}>
            {online ? "Save and test" : "Save"}
          </button>
        )}
      </form>
      {/* It saves by itself, so other unsaved settings do not concern it. */}
      {ways.some((w) => w.outside && w.id !== shown.way) && (
        <div className="wayField">
          <label className="check">
            <input
              type="checkbox"
              disabled={busy}
              checked={!!p.outside}
              onChange={(e) =>
                void save(
                  "projects/outside",
                  { repo: p.repo, allow: e.target.checked },
                  () => {},
                )
              }
            />
            Assistant may ask to work outside
          </label>
          <p>
            For a problem that can only be solved on {computer.name} itself.
            Somebody approves the plan each time. Assistant then works once with
            the account of that computer's user and can reach their files and
            sign-ins.
          </p>
        </div>
      )}
      {way && (!changed || (helped && suggested)) && (
        <div className="wayTest">
          {tried && (
            <p
              className={tried.state === "failed" ? "bad" : undefined}
              role="status"
            >
              {running ? (
                `Testing: ${tried.detail}…`
              ) : tried.state === "failed" ? (
                failedTest(tried)
              ) : (
                <>
                  <strong className="passed">The test passed.</strong>{" "}
                  {tried.detail}
                </>
              )}
            </p>
          )}
          {curable && outside}
          {tried?.state === "failed" && !curable && (
            <button
              type="button"
              className="primary"
              disabled={busy || !online || !!way.problem}
              onClick={() =>
                assist(
                  tried.suggested
                    ? "The suggested settings for how jobs run failed their test. Find the cause and solve it."
                    : "The settings for how the jobs of this project run failed their test. Find the cause and suggest settings that work.",
                )
              }
            >
              Let Assistant solve it
            </button>
          )}
          {tried && <TestSteps repo={p.repo} tried={tried} />}
          {!running &&
            closed.map((a) => (
              <div className="signInRow" key={a.id}>
                <p className="bad">
                  {agentProviders[a.id]} is not signed in there.
                </p>
                <AgentSignIn
                  computer={{
                    id: computer.id,
                    name:
                      computer.name +
                      (way.agents ? ` (${way.name.toLowerCase()})` : ""),
                  }}
                  provider={a.id}
                  project={p.repo}
                />
              </div>
            ))}
          {!running && !changed && (
            <button
              disabled={busy || !online}
              onClick={() =>
                void save("projects/way/test", { repo: p.repo }, () => {})
              }
            >
              {tried ? "Test again" : "Test"}
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** Deletes what a switch keeps between jobs, and says what became of it. */
function Clear({
  label,
  question,
  body,
  disabled,
  send,
}: {
  label: string;
  question: string;
  body: object;
  disabled: boolean;
  send: Send;
}) {
  const [said, setSaid] = useState<Saved>();
  const fail = (text: string) => setSaid({ ok: false, text });
  return (
    <div className="wayClear">
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (!confirm(question)) return;
          setSaid(undefined);
          void send(
            "projects/way/clear",
            body,
            ({ text }) => setSaid({ ok: true, text }),
            fail,
            fail,
          );
        }}
      >
        {label}
      </button>
      <SaveState saved={said} />
    </div>
  );
}

/** What the last test did. It is open while that matters. */
function TestSteps({ repo, tried }: { repo: string; tried: Tried }) {
  const running = tried.state === "running";
  const matters = tried.state !== "passed";
  const [open, setOpen] = useState(matters);
  useEffect(() => {
    if (matters) setOpen(true);
  }, [matters]);
  // The id makes the page load the steps of a test that it did not see run.
  const { entries, error } = useEntries(
    "/api/v1/projects/way/steps?repo=" +
      encodeURIComponent(repo) +
      (running ? "" : "&test=" + tried.id),
    running,
    1000,
  );
  if (error && !entries.length)
    return <p role="alert">Could not load the steps of the test.</p>;
  if (!entries.length) return null;
  const started = new Date(entries[0].created * 1000);
  return (
    <details
      className="testSteps"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        Steps of the test at{" "}
        <time dateTime={started.toISOString()} title={started.toLocaleString()}>
          {started.toLocaleTimeString([], { timeStyle: "short" })}
        </time>
      </summary>
      <Steps entries={entries} active={running} />
    </details>
  );
}

/** Secret environment variables for every job of a project. Their values never
 *  come back to the page. */
export function Variables({
  project: p,
  busy,
  send,
}: {
  project: Project;
  busy: boolean;
  send: Send;
}) {
  const [saved, save] = useSaving(send);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const ofFeeds = feedVariables(p);
  const names = (JSON.parse(p.vars || "[]") as string[]).filter(
    (name) => !ofFeeds.includes(name),
  );
  const change = (name: string, value?: string) =>
    save("projects/value", { repo: p.repo, name, value }, () => {
      if (value === undefined) return;
      setName("");
      setValue("");
    });
  return (
    <>
      {names.map((name) => (
        <div className="field" key={name}>
          <span>Variable</span>
          <div>
            <output>{name}</output>
            <button
              aria-label={"Remove " + name}
              disabled={busy}
              onClick={() => void change(name)}
            >
              Remove
            </button>
          </div>
        </div>
      ))}
      <form
        className="variable"
        aria-label={"New variable for " + p.repo}
        onSubmit={(e) => {
          e.preventDefault();
          void change(name.trim(), value);
        }}
      >
        <div className="field">
          <span>Add variable</span>
          <div>
            <input
              aria-label="Name of the variable"
              placeholder="NAME"
              value={name}
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
            />
            <input
              aria-label="Value of the variable"
              type="password"
              placeholder="Secret value"
              value={value}
              autoComplete="new-password"
              onChange={(e) => setValue(e.target.value)}
            />
            <button disabled={busy || !name.trim() || !value}>Save</button>
            <SaveState saved={saved} />
          </div>
        </div>
        <p>
          Every job of this project gets them in its environment, for example to
          reach a private package feed. Results leave out values of 8 or more
          characters.
        </p>
      </form>
    </>
  );
}

import { feedVariables } from "./Feeds";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Steps, useEntries } from "./Activity";
import type { Snapshot } from "./app";
import { Dots } from "./Dots";
import { AgentAccount, agentLacks } from "./AgentAccount";
import { AgentInstall } from "./AgentInstall";
import { AgentSignIn } from "./AgentSignIn";
import { config } from "./Agents";
import {
  agentAt,
  isOnline,
  waysOf,
  type Computer,
  type Way,
} from "./Computers";
import { Field } from "./Field";
import { OutsideHelp, testPlan } from "./OutsideHelp";
import { agentProviders, providerOf, type AgentProvider } from "./model";
import { SaveState, useSaving, type Saved, type Send } from "./saving";
import { hasSign, WaySign } from "./WaySign";
import { waySteps, type Facts, type StepId } from "./waySteps";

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
  suggested?: Choice;
  /** What Assistant could do on the computer about a failed test. */
  remedy?: string;
  /** The computer had a problem with this way when the test ended. */
  blocked?: boolean;
  agents?: {
    id: AgentProvider;
    signedOut: boolean;
    signedIn?: boolean;
    computerAccount?: boolean;
    accountProblem?: string;
  }[];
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

/** Whether there is anything to say about how jobs of a project run there. An
 *  earlier program does not say it. */
export function hasChoice(computer: Computer, p: Project) {
  const ways = waysOf(computer);
  return (
    !!ways?.length && (ways.length > 1 || !!ways[0].fields.length || !!p.choice)
  );
}
/** Whether the last test failed because of a problem of the computer that is
 *  gone now. */
function isSolved(p: Project, ways: Way[]) {
  const tried = triedOf(p);
  if (tried?.state !== "failed" || !tried.blocked) return false;
  const id = tried.suggested?.way ?? choiceOf(p)?.way ?? ways[0].id;
  const way = ways.find((w) => w.id === id);
  return !!way && !way.problem;
}
/** The agents that work on a project: those of its steps and Assistant's.
 *  Requests are always defined with the default one. */
function agentsOfProject(snapshot: Snapshot, p: Project) {
  const usual: AgentProvider = providerOf(snapshot.defaultAgent?.[0]);
  const steps: { type?: string; actor?: string }[] =
    JSON.parse(p.graph || "{}").steps ?? [];
  const used = steps
    .filter((s) => ["read", "write", "define"].includes(s.type ?? ""))
    .map((s) => {
      const agent =
        s.type !== "define" && snapshot.agents?.find((a) => a.id === s.actor);
      return agent ? providerOf(config(agent)) : usual;
    });
  const assistant: AgentProvider = providerOf(
    snapshot.assistantAgent?.[0] ?? snapshot.defaultAgent?.[0],
  );
  return [...new Set([assistant, ...used])];
}

/** How the jobs of a project run on its computer: a choice, and what is left to
 *  do until they can. The computer says which ways it has and what there is to
 *  choose. */
export function RunsIn({
  project: p,
  snapshot,
  computer,
  busy,
  send,
  assist,
  assistant,
  suggestion,
  stop,
  showComputers,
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
  /** Ends what Assistant does, where it can be stopped from here. */
  stop?: () => void;
  showComputers: () => void;
}) {
  const [saved, save] = useSaving(send);
  const [draft, setDraft] = useState<Choice>();
  const [open, setOpen] = useState(false);
  const form = useId();
  // Settings that were saved elsewhere, such as by Assistant, end the draft.
  useEffect(() => setDraft(undefined), [p.choice]);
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
  if (!hasChoice(computer, p)) return null;
  const now = chosen ?? { way: ways![0].id, settings: {} };
  const shown = draft ?? now;
  const way = ways!.find((w) => w.id === shown.way);
  const tried = triedOf(p);
  const online = isOnline(snapshot, computer.id);
  const changed = !!draft && !same(shown, now);
  // Another way was chosen, and nothing was entered for it.
  const fresh =
    changed && shown.way !== now.way && !Object.keys(shown.settings).length;
  const running = tried?.state === "running";
  const solved = isSolved(p, ways!);
  const curable = !changed && !solved && !!testPlan(p, computer);
  const repairing = !!p.helped && JSON.parse(p.helped).state === "running";
  const working = assistant === "working" || repairing;
  // It keeps something of the saved way.
  const saves = shown.way === chosen?.way;
  const called = p.name || p.repo.split("/").pop();
  const set = (id: string, value: string) => {
    const { [id]: _, ...settings } = shown.settings;
    if (value.trim()) settings[id] = value;
    setDraft({ ...shown, settings });
  };

  // Such a way has agents and sign-ins of its own. Only a test looks at them.
  const apart = !!way?.agents;
  const needed = agentsOfProject(snapshot, p);
  const agents = needed.flatMap((id): Facts["agents"] => {
    const all = shown.way === now.way ? tried?.agents : undefined;
    if (apart && !all) return [{ id, state: "unknown" }];
    const there = apart ? all!.find((a) => a.id === id) : agentAt(computer, id);
    if (there === null || there?.signedOut) return [{ id, state: "lacks" }];
    // Some programs do not say it.
    return there?.signedIn ? [{ id, state: "ready" }] : [];
  });
  // Whoever saved this way has decided about its settings.
  const settled = !changed && !!chosen;
  const steps = waySteps({
    able: online && !!way && !way.problem,
    agents,
    fields: !!way?.fields.length,
    settled,
    draft: !changed ? undefined : fresh ? "way" : "entries",
    test: changed ? undefined : solved ? "solved" : tried?.state,
    assistant: !!suggestion || working,
  });
  const current = steps.find((s) => s.state === "now")?.id;
  const place = {
    id: computer.id,
    name: computer.name + (way?.agents ? ` (${way.name.toLowerCase()})` : ""),
  };
  const missing = (id: StepId) =>
    !apart && agentAt(computer, id as AgentProvider) === null;
  const trouble = !online
    ? `${computer.name} is offline. Work waits until MergeYard runs there again. Start it on that computer.`
    : !way
      ? `${computer.name} cannot run jobs in the way that this project chose. Work waits until you choose another one.`
      : way.problem && `${way.problem} Work waits until then.`;
  const works = assistant && (
    <div className="wayState">
      <p role="status">
        {assistant === "working" ? (
          <>
            Assistant is working <Dots /> This can take a while.
          </>
        ) : (
          "Assistant has a suggestion for you."
        )}
      </p>
      <button type="button" onClick={() => assist()}>
        {assistant === "working" ? "Show conversation" : "Show suggestion"}
      </button>
      {assistant === "working" && stop && (
        <button type="button" onClick={stop}>
          Stop
        </button>
      )}
    </div>
  );
  const ask = (verb: string) =>
    assist(
      verb +
        ` how the jobs of this project run in “${way!.title || way!.name}” (${way!.id}). Look at the project first and find out what its build and tests need. Then suggest all settings.`,
    );
  const again = (primary = false) => (
    <button
      type="button"
      className={primary ? "primary" : undefined}
      disabled={busy || !online || running || working || !!way?.problem}
      onClick={() => void save("projects/way/test", { repo: p.repo }, () => {})}
    >
      {tried ? "Test again" : "Test"}
    </button>
  );
  const submit = (primary: boolean) => (
    <button
      type="submit"
      form={form}
      className={primary ? "primary" : undefined}
      disabled={busy}
    >
      {online ? "Save and test" : "Save"}
    </button>
  );
  const outside = (
    <OutsideHelp project={p} computer={computer} busy={busy} send={send} />
  );

  function title(id: StepId, done: boolean) {
    switch (id) {
      case "computer":
        return done
          ? `${computer.name} can run jobs this way`
          : `Get ${computer.name} ready`;
      case "assistant":
        return done
          ? "The settings are chosen"
          : working && settled
            ? `Assistant works for ${called}`
            : `Find out what ${called} needs`;
      case "test":
        return done ? "The test passed" : "Test the settings";
    }
    const name = agentProviders[id];
    if (done)
      return tried?.agents?.find((a) => a.id === id)?.computerAccount
        ? `${name} uses this computer’s account`
        : `${name} is signed in`;
    return missing(id) ? `Install ${name}` : `Sign in to ${name}`;
  }
  /** What to do about the step that is next. */
  function action(id: StepId): ReactNode {
    switch (id) {
      case "computer":
        return (
          <>
            <p className="bad" role="status">
              {trouble}
            </p>
            {!changed && outside}
            {online && way && (
              <button type="button" onClick={showComputers}>
                Open Computers
              </button>
            )}
          </>
        );
      case "assistant":
        if (suggestion)
          return (
            <section className="waySuggestion" aria-label="Suggestion">
              <h4>Assistant suggests new settings</h4>
              <div ref={suggestion} />
            </section>
          );
        if (repairing) return outside;
        if (works) return works;
        return (
          <>
            <p>
              Assistant looks at the project and finds out what its build and
              tests need. You approve its settings, and MergeYard tests them
              before any job uses them.
            </p>
            {/* Until the new way is saved, it works where the jobs run now. */}
            {changed && agentLacks(computer, needed[0], p) ? (
              <AgentAccount
                provider={needed[0]}
                computer={computer}
                project={p}
                primary
              />
            ) : (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => ask("Set up")}
              >
                Start with Assistant
              </button>
            )}
          </>
        );
      case "test":
        if (changed)
          return (
            <>
              <p>
                {fresh
                  ? "Jobs run this way once you save it."
                  : "Your settings are not saved yet."}
              </p>
              {!(open && way?.fields.length) && submit(true)}
            </>
          );
        if (running) return <p role="status">Testing: {tried.detail}…</p>;
        if (tried?.state !== "failed")
          return (
            <>
              <p>
                It starts this way once, without the code, and shows whether an
                agent has to sign in there.
              </p>
              {again(true)}
            </>
          );
        if (solved)
          return (
            <>
              <p role="status">
                The last test failed because of a problem on {computer.name}{" "}
                that is solved now.
              </p>
              {again(true)}
            </>
          );
        return (
          <>
            <p className="bad" role="status">
              {failedTest(tried)}
            </p>
            {curable ? (
              outside
            ) : (
              <div className="wayButtons">
                {!assistant && (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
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
                {again()}
              </div>
            )}
          </>
        );
    }
    return missing(id) ? (
      <AgentInstall key={id} computer={computer} provider={id} />
    ) : (
      <AgentSignIn
        key={id}
        computer={place}
        provider={id}
        // A way that is not saved yet is not where the project runs.
        project={shown.way === now.way ? p.repo : undefined}
        primary
      />
    );
  }
  function waits(id: StepId) {
    return agents.some((a) => a.id === id && a.state === "unknown")
      ? "The test shows whether this is needed."
      : `After “${title(current!, false)}”`;
  }

  const fields = (way?.fields ?? []).filter(
    (f) => !f.when || isOn(way, f.when, shown),
  );
  // The project does not use them, so they are no step.
  const others = (Object.keys(agentProviders) as AgentProvider[]).filter(
    (id) =>
      !needed.includes(id) &&
      (apart
        ? tried?.agents?.some((a) => a.id === id && a.signedOut)
        : agentAt(computer, id)?.signedOut),
  );
  const signed = (Object.keys(agentProviders) as AgentProvider[]).filter(
    (id) =>
      apart
        ? tried?.agents?.some((a) => a.id === id && a.signedIn)
        : agentAt(computer, id)?.signedIn,
  );
  // A person can also decide to go without any setting.
  const undecided = steps.some(
    (s) => s.id === "assistant" && s.state !== "done",
  );
  return (
    <div className="runsIn">
      <div
        className="ways"
        role="radiogroup"
        aria-label={"Way to run jobs of " + p.repo}
      >
        {ways!.map((w) => {
          const recommended = w.recommended && ways!.length > 1;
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
                  setDraft(w.id === now.way ? now : { way: w.id, settings: {} })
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
      {!saved?.ok && <SaveState saved={saved} />}
      {current ? (
        <ol className="waySteps" aria-label="What is left to do">
          {steps.map(({ id, state }) => (
            <li
              key={id}
              className={state}
              aria-current={state === "now" ? "step" : undefined}
            >
              <span aria-hidden="true">{state === "done" ? "✓" : ""}</span>
              <div>
                <b>{title(id, state === "done")}</b>
                {state === "done" && <span className="wayDone"> (done)</span>}
                {state === "now" && action(id)}
                {state === "later" && <small>{waits(id)}</small>}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <div className="wayReady">
          <p role="status">
            <strong>Ready.</strong> {way!.about.split(/(?<=\.)\s/)[0]}
          </p>
          <div className="wayButtons">
            {(way!.fields.length > 0 || tried) && again()}
            {way!.fields.length > 0 && !assistant && (
              <button
                type="button"
                disabled={busy}
                onClick={() => ask("Check and improve")}
              >
                Let Assistant check it
              </button>
            )}
          </div>
        </div>
      )}
      {current !== "assistant" && works}
      <details
        className="wayMore"
        open={open}
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        <summary>Settings</summary>
        <form
          id={form}
          aria-label={"How jobs of " + p.repo + " run"}
          onSubmit={(e) => {
            e.preventDefault();
            void save("projects/way", { repo: p.repo, choice: shown }, () =>
              setDraft(undefined),
            );
          }}
        >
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
                  saves &&
                  isOn(way, f.id, now) &&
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

          {open &&
            fields.length > 0 &&
            (changed || undecided) &&
            submit(changed && current === "test")}
        </form>
        {/* It saves by itself, so other unsaved settings do not concern it. */}
        {ways!.some((w) => w.outside && w.id !== shown.way) && (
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
              Somebody approves the plan each time. Assistant then works once
              with the account of that computer's user and can reach their files
              and sign-ins.
            </p>
          </div>
        )}

        {!changed &&
          others.map((id) => (
            <div className="signInRow" key={id}>
              <p>
                {agentProviders[id]} is not signed in there. This project does
                not use it.
              </p>
              {tried?.agents?.find((a) => a.id === id)?.accountProblem && (
                <p>{tried.agents.find((a) => a.id === id)?.accountProblem}</p>
              )}
              <AgentSignIn computer={place} provider={id} project={p.repo} />
            </div>
          ))}
        {!changed &&
          online &&
          signed.map((id) => (
            <div className="signInRow" key={id}>
              <p>
                {agentProviders[id]}
                {tried?.agents?.find((a) => a.id === id)?.computerAccount
                  ? " uses this computer’s account."
                  : " is signed in there."}
              </p>
              <AgentSignIn
                computer={place}
                provider={id}
                project={p.repo}
                change
              />
            </div>
          ))}
        {!(current === "computer" && online && way) && (
          <button type="button" onClick={showComputers}>
            Open Computers
          </button>
        )}
      </details>
      {tried && !changed && <TestSteps repo={p.repo} tried={tried} />}
    </div>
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
    setOpen(matters);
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
        Details of the last test ·{" "}
        <time dateTime={started.toISOString()} title={started.toLocaleString()}>
          {started.toLocaleTimeString([], { timeStyle: "short" })}
        </time>
      </summary>
      {tried.state === "passed" && tried.detail && <p>{tried.detail}</p>}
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

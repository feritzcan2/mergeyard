import { useState } from "react";
import type { Snapshot } from "./app";
import { Automation, startsWithWorkflow } from "./Automation";
import { computerOf, isOnline, waysOf } from "./Computers";
import { Field, Settings } from "./Field";
import { ProjectAccount, texts, useProjectChecks } from "./ProjectAccount";
import { waitsFor } from "./attention";
import { addressOf, SourceSettings } from "./GitSource";
import { Feeds, feedsNeeding } from "./Feeds";
import {
  choiceOf,
  hasChoice,
  RunsIn,
  Variables,
  type Assist,
  type AssistantState,
} from "./RunsIn";
import { SaveState, useSaving, type Send } from "./saving";
import { Tabs } from "./Tabs";
import "./projects.css";

type Project = Snapshot["projects"][number];

/** How much of a project waits for this person. */
function waits(snapshot: Snapshot, repo: string) {
  const { answers, problems } = waitsFor(snapshot);
  return [...answers, ...problems].filter((x) => x.repo === repo).length;
}

function watching(p: Project) {
  if (startsWithWorkflow(p)) return "Starts with the first workflow";
  if (!p.enabled) return "Manual tests only";
  if (!p.seeded) return "Recording existing pull requests…";
  return p.source ? "Automation is on" : "Runs on new commits";
}

/** The approval steps that go on without asking anyone. */
function alwaysApproved(p: Project): { id: string; name: string }[] {
  try {
    const ids: string[] = JSON.parse(p.alwaysApprove);
    return JSON.parse(p.graph ?? "{}").steps.filter((s: { id: string }) =>
      ids.includes(s.id),
    );
  } catch {
    return [];
  }
}

/** The computer of a project, and why its jobs cannot run there now. */
function place(snapshot: Snapshot, p?: Project) {
  const computer = computerOf(snapshot, p);
  if (!computer)
    return {
      text: snapshot.computers?.length ? "Not chosen" : "Not connected",
      bad: true,
    };
  const online = isOnline(snapshot, computer.id);
  return {
    computer,
    text: computer.name + (online ? "" : " · Offline"),
    bad: !online,
  };
}

/**
 * The computer of a project, and how and where that runs jobs. A project that
 * is only proposed has no chosen computer yet.
 */
export function runsOn(snapshot: Snapshot, repo: string) {
  const project = snapshot.projects.find((p) => p.repo === repo);
  const { computer, text } = place(snapshot, project);
  const choice = choiceOf(project);
  // Without a choice it is the usual way of the computer.
  const chosen =
    choice && computer && waysOf(computer)?.find((w) => w.id === choice.way);
  const how =
    !chosen || chosen.name === computer?.way
      ? [computer?.way, computer?.folder]
      : [chosen.name];
  return [text, ...how].filter(Boolean).join(" · ");
}

/** The sign of the way that the jobs of a project run, if it has one. */
export function signOf(snapshot: Snapshot, repo: string) {
  const project = snapshot.projects.find((p) => p.repo === repo);
  const { computer } = place(snapshot, project);
  const ways = computer && waysOf(computer);
  const choice = choiceOf(project);
  return (choice ? ways?.find((w) => w.id === choice.way) : ways?.[0])?.sign;
}

/** What the project switcher says about a project. Automation is the normal
 *  case, so only its absence has a word. */
export function glance(snapshot: Snapshot, p: Project) {
  return {
    repo: p.repo,
    name: p.name,
    address: addressOf(p),
    waiting: waits(snapshot, p.repo) + feedsNeeding(p),
    error: p.error,
    manual: !p.enabled && !startsWithWorkflow(p),
  };
}

/** A setting that is saved as soon as it is chosen. */
function Choice({
  label,
  name,
  title,
  value,
  options,
  busy,
  send,
  path,
  body,
}: {
  label: string;
  /** What assistive technology calls the control. */
  name: string;
  title?: string;
  value: string;
  options: [value: string, text: string][];
  busy: boolean;
  send: Send;
  path: string;
  body: (value: string) => unknown;
}) {
  const [saved, save] = useSaving(send);
  const [next, setNext] = useState<string>();
  async function choose(value: string) {
    // It stays as chosen until the server has answered.
    setNext(value);
    await save(path, body(value), () => {});
    setNext(undefined);
  }
  return (
    <Field label={label} saved={saved}>
      <select
        aria-label={name}
        title={title}
        disabled={busy}
        value={next ?? value}
        onChange={(e) => void choose(e.target.value)}
      >
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </Field>
  );
}

const logins = (text: string) => text.split(/[,\s]+/).filter(Boolean);
function SkippedAuthors({
  project: p,
  busy,
  send,
}: {
  project: Project;
  busy: boolean;
  send: Send;
}) {
  const [saved, save, refuse] = useSaving(send);
  // What someone types, for the settings it was typed over.
  const [edit, setEdit] = useState<{ text: string; revision: number }>();
  const now = logins(p.excluded ?? "").join(", ");
  const changed = !!edit && logins(edit.text).join(", ") !== now;
  // The saved list is shown again after someone else changed it.
  const outdated = (reason: string) => {
    setEdit(undefined);
    refuse(reason);
  };
  async function submit() {
    if (!edit || busy) return;
    if (changed)
      await save(
        "projects",
        {
          repo: p.repo,
          revision: edit.revision,
          excluded: logins(edit.text),
        },
        () => setEdit(undefined),
        outdated,
      );
    else setEdit(undefined);
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Field label="Skip authors" saved={saved}>
        <input
          title="GitHub usernames whose commits start no automatic run"
          value={edit?.text ?? now}
          placeholder="GitHub usernames"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) =>
            setEdit({
              text: e.target.value,
              revision: edit?.revision ?? p.revision,
            })
          }
          onBlur={() => void submit()}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            setEdit(undefined);
            refuse("");
          }}
        />
      </Field>
      {changed && (
        <p>
          Saved when you press Return or leave the field. Their future commits
          start no automatic run. Current runs continue.
        </p>
      )}
    </form>
  );
}

/** Deletes the project after a second look at what goes with it. The page
 *  leaves by itself once the project is gone. */
function DeleteProject({
  project: p,
  busy,
  send,
}: {
  project: Project;
  busy: boolean;
  send: Send;
}) {
  const [asking, ask] = useState(false);
  const [error, fail] = useState("");
  if (!asking)
    return (
      <Settings title="Delete project">
        <button disabled={busy} onClick={() => ask(true)}>
          Delete project…
        </button>
      </Settings>
    );
  function remove() {
    fail("");
    void send("projects/delete", { repo: p.repo }, () => {}, fail, fail);
  }
  return (
    <Settings title="Delete project">
      <div className="autoReview" role="group" aria-label="Confirm deletion">
        <p>
          Delete {p.name ? `${p.name} (${addressOf(p)})` : p.repo}? Its work
          stops. Its workflow, settings, runs, Slack requests and channel links
          are deleted, and people who were invited to it lose access. This
          cannot be undone.
        </p>
        <p>
          The repository, its pull requests and the messages in Slack stay as
          they are. So do agents and saved steps, which all projects share.
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="autoActions">
          <button
            autoFocus
            disabled={busy}
            onClick={() => {
              fail("");
              ask(false);
            }}
          >
            Cancel
          </button>
          <button className="bad" disabled={busy} onClick={remove}>
            {busy ? "Deleting…" : "Delete project"}
          </button>
        </div>
      </div>
    </Settings>
  );
}

/** Where the jobs of one project run, and what they get there. */
export function ProjectRuntime({
  project: p,
  snapshot,
  busy,
  send,
  showComputers,
  assist,
  assistant,
  suggestion,
  stop,
}: {
  project: Project;
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
  showComputers: () => void;
  assist: Assist;
  assistant?: AssistantState;
  suggestion?: (place: HTMLElement | null) => void;
  /** Ends what Assistant does, where it can be stopped from here. */
  stop?: () => void;
}) {
  const computers = snapshot.computers ?? [];
  const at = place(snapshot, p);
  const chooses = !!at.computer && hasChoice(at.computer, p);
  return (
    <div className="projectSettings">
      {feedsNeeding(p) > 0 && <Feeds project={p} busy={busy} send={send} />}
      <Settings title="Computer">
        {/* With a single computer there is nothing to choose. */}
        {computers.length > (at.computer ? 1 : 0) && (
          <Choice
            label="Runs on"
            name={"Computer for " + p.repo}
            value={at.computer?.id ?? ""}
            options={[
              ...(at.computer
                ? []
                : [["", "Choose a computer"] as [string, string]]),
              ...computers.map((c): [string, string] => [
                c.id,
                c.name + (isOnline(snapshot, c.id) ? "" : " · Offline"),
              ]),
            ]}
            busy={busy}
            send={send}
            path="projects/computer"
            body={(value) => ({ repo: p.repo, computer: value })}
          />
        )}
        {at.bad && !chooses && (
          <p className="bad" role="status">
            {!computers.length
              ? "No computer is connected. Work of this project waits until one is there."
              : !at.computer
                ? "Work of this project waits until you choose a computer."
                : "Work waits until MergeYard runs again on this computer."}
          </p>
        )}
        {at.computer && (
          <RunsIn
            key={at.computer.id}
            project={p}
            snapshot={snapshot}
            computer={at.computer}
            busy={busy}
            send={send}
            assist={assist}
            assistant={assistant}
            suggestion={suggestion}
            stop={stop}
            showComputers={showComputers}
          />
        )}
        {!chooses && (
          <button onClick={showComputers}>
            {computers.length ? "Open Computers" : "Connect computer"}
          </button>
        )}
      </Settings>
      {!feedsNeeding(p) && <Feeds project={p} busy={busy} send={send} />}
      <Settings title="Variables">
        <Variables project={p} busy={busy} send={send} />
      </Settings>
    </div>
  );
}

/** The settings of one project. */
export function ProjectDetail({
  project: p,
  snapshot,
  busy,
  send,
  showRuns,
  showProblems,
  showFlow,
}: {
  project: Project;
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
  showRuns: () => void;
  showProblems: () => void;
  showFlow: (repo: string) => void;
}) {
  const problems = waits(snapshot, p.repo);
  const [started, saveStart] = useSaving(send);
  const [account, saveAccount] = useSaving(send);
  const github = snapshot.githubAccess?.projects[p.repo];
  useProjectChecks(snapshot, p.source ? [] : [p.repo]);
  const automation = (
    <Automation
      key={[p.repo, p.workflow, p.enabled].join(":")}
      project={p}
      busy={busy}
      saved={started}
      send={saveStart}
      showFlow={showFlow}
    >
      <Choice
        label="First results"
        name={"First results for " + p.repo}
        title="Whether the workflow waits for you when a step with new settings has its first result"
        value={p.alwaysAccept ? "always" : "review"}
        options={[
          ["review", "Wait for review"],
          ["always", "Always accept"],
        ]}
        busy={busy}
        send={send}
        path="projects/first-results"
        body={(value) => ({ repo: p.repo, always: value === "always" })}
      />
      {alwaysApproved(p).map((step) => (
        <div className="field" key={step.id}>
          <span>Always approved</span>
          <div>
            <output>{step.name}</output>
            <button
              aria-label={"Ask again about " + step.name}
              disabled={busy}
              onClick={() =>
                void send(
                  "projects/ask-again",
                  { repo: p.repo, step: step.id },
                  () => {},
                )
              }
            >
              Ask again
            </button>
          </div>
        </div>
      ))}
      {!p.source && <SkippedAuthors project={p} busy={busy} send={send} />}
    </Automation>
  );
  const general = (
    <>
      {p.source ? (
        <SourceSettings
          key={computerOf(snapshot, p)?.id}
          repo={p.repo}
          computer={computerOf(snapshot, p)?.id}
          source={p.source}
          busy={busy}
          send={send}
        />
      ) : (
        <Settings title="GitHub">
          <div className="field">
            <span>Works as</span>
            <div>
              <ProjectAccount
                repo={p.repo}
                snapshot={snapshot}
                busy={busy}
                send={saveAccount}
              />
              <SaveState saved={account} />
            </div>
          </div>
        </Settings>
      )}
      <DeleteProject project={p} busy={busy} send={send} />
    </>
  );
  return (
    <div className="projectSettings">
      <div className="projectBar">
        <h3>{p.name || p.repo}</h3>
        {p.name && <span>{addressOf(p)}</span>}
        <span className={p.error ? "bad" : undefined}>
          {p.error || watching(p)}
        </span>
        {problems > 0 && (
          <button className="bad" onClick={showProblems}>
            {problems + (problems === 1 ? " needs" : " need") + " attention"}
          </button>
        )}
        <button onClick={showRuns}>View runs</button>
      </div>
      <Tabs
        label="Settings"
        tabs={[
          { name: "Automation", content: automation },
          {
            name: "General",
            waits: !!github && texts[github.access].tone === "warn",
            content: general,
          },
        ]}
      />
    </div>
  );
}

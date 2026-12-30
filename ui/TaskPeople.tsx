import { useState, type ReactNode } from "react";
import type { Intake } from "./Requests";

/** An account in one service. Its name can change, the other fields do not. */
export type Identity = {
  provider: string;
  namespace: string;
  subject: string;
  name: string;
};
/** Who asked for the work, and who takes care of the code. */
export type People = { owner: Identity | null; developer: Identity | null };
/** Everybody who can take a role. */
export type Known = {
  developers?: { account: number; login: string; bot: number }[];
  contacts?: { login: string; team: string; member: string }[];
  names?: Intake["names"];
  team?: string;
};
type Change = (role: keyof People, person: Identity | null) => Promise<unknown>;

const services: Record<string, string> = {
  github: "GitHub",
  slack: "Slack",
  jira: "Jira",
};
export const keyOf = (p: Identity) =>
  [p.provider, p.namespace, p.subject].join("\n");

/** What the server gets to know about a choice. */
export const choice = (role: keyof People, person: Identity | null) => ({
  role,
  person: person && {
    provider: person.provider,
    namespace: person.namespace,
    subject: person.subject,
  },
});

/** Whoever is a developer already is not offered once more by their Slack name. */
export function choices({
  developers = [],
  contacts = [],
  names = [],
  team,
}: Known): Identity[] {
  const linked = new Set(contacts.map((c) => c.team + " " + c.member));
  return [
    ...developers
      .filter((d) => !d.bot)
      .map((d) => ({
        provider: "github",
        namespace: "",
        subject: String(d.account),
        name: d.login,
      })),
    ...(team
      ? names
          .filter((n) => /^[UW]/.test(n.id) && !linked.has(team + " " + n.id))
          .map((n) => ({
            provider: "slack",
            namespace: team,
            subject: n.id,
            name: n.name,
          }))
      : []),
  ];
}

function Role({
  label,
  person,
  known,
  busy,
  choose,
}: {
  label: string;
  person: Identity | null;
  known: Identity[];
  busy: boolean;
  choose: (person: Identity | null) => Promise<unknown>;
}) {
  // A choice stays as made until the server has answered.
  const [made, setMade] = useState<string>();
  const current = person ? keyOf(person) : "";
  const all =
    person && !known.some((p) => keyOf(p) === current)
      ? [person, ...known]
      : known;
  return (
    <select
      aria-label={label}
      disabled={busy || made !== undefined}
      value={made ?? current}
      onChange={async (e) => {
        const key = e.target.value;
        setMade(key);
        await choose(all.find((p) => keyOf(p) === key) ?? null);
        setMade(undefined);
      }}
    >
      <option value="">Nobody</option>
      {Object.entries(services).map(([provider, name]) => {
        const some = all.filter((p) => p.provider === provider);
        return (
          some.length > 0 && (
            <optgroup key={provider} label={name}>
              {some.map((p) => (
                <option key={keyOf(p)} value={keyOf(p)}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          )
        );
      })}
    </select>
  );
}

/** The two people of a task, as facts of its page. */
export function peopleFacts(
  people: People,
  known: Known,
  busy: boolean,
  change: Change,
): [string, ReactNode][] {
  const all = choices(known);
  const role = (label: string, of: keyof People): [string, ReactNode] => [
    label,
    <Role
      label={label}
      person={people[of]}
      known={all}
      busy={busy}
      choose={(person) => change(of, person)}
    />,
  ];
  return [role("Owner", "owner"), role("Developer", "developer")];
}

import { useEffect, useRef, useState } from "react";
import type { Snapshot } from "./app";
import { runHash } from "./routes";
import { subject } from "./RunChain";

type Waiting = {
  state: string;
  manualChain?: number | null;
  manualOwner?: boolean;
};
/** A run that does not go on until this person answers. */
export const needsAnswer = (r: Waiting) =>
  r.state === "Trial ready" ||
  (r.state === "Awaiting approval" && (!r.manualChain || !!r.manualOwner));

/** All that waits for this person: runs to answer, and work that stopped. Only
 *  an administrator can answer. */
export const waitsFor = ({ me, runs, problems }: Snapshot) => ({
  answers: me.role === "admin" ? runs.filter(needsAnswer) : [],
  problems: problems.filter((p) => !p.dismissed),
});

/** A suggestion of Assistant for a step that took long. Nothing waits for it. */
export const suggests = (p: { code: string }) => p.code.startsWith("advice-");

type News = { key: string; title: string; body: string; hash: string };
/** All that waits for an administrator now. */
function news(snapshot: Snapshot): News[] {
  const work = (r: Snapshot["runs"][number] | Snapshot["problems"][number]) =>
    [subject(r.number, r.source) || r.repo, r.title]
      .filter(Boolean)
      .join(" · ");
  const { answers, problems } = waitsFor(snapshot);
  return [
    ...answers.map((r) => ({
      key: "run " + r.id,
      title:
        (r.state === "Trial ready"
          ? "Review the first result"
          : "Your answer is needed") + (r.label ? ": " + r.label : ""),
      body: work(r),
      hash: runHash(r.id),
    })),
    ...problems.map((p) => ({
      key: ["problem", p.repo, p.code, p.since].join(" "),
      title:
        (suggests(p) ? "Assistant has a suggestion" : "Work needs attention") +
        (p.label ? ": " + p.label : ""),
      body: work(p),
      hash: p.run ? runHash(p.run) : "#/problems",
    })),
  ];
}

const KEY = "mergeyard-notifications";
const supported = "Notification" in window;
const wanted = () =>
  supported &&
  Notification.permission === "granted" &&
  localStorage.getItem(KEY) === "on";

/** Counts what waits in the title of the tab. The Mac app shows that number on
 *  its icon. What is new while nobody looks also becomes a notification. */
export function useAttention(snapshot?: Snapshot) {
  const known = useRef<Set<string>>(undefined);
  const items = snapshot?.me.role === "admin" ? news(snapshot) : [];
  const count = items.length;
  useEffect(() => {
    document.title = (count ? "(" + count + ") " : "") + "MergeYard";
  }, [count]);
  useEffect(() => {
    if (!snapshot) return;
    const before = known.current;
    known.current = new Set(items.map((item) => item.key));
    if (!before || !wanted() || document.hasFocus()) return;
    const fresh = items.filter((item) => !before.has(item.key));
    const shown =
      fresh.length > 3
        ? [
            {
              key: "several",
              title: fresh.length + " things wait for you",
              body: "Open MergeYard to see them.",
              hash: "#/problems",
            },
          ]
        : fresh;
    for (const item of shown) {
      // The same tag in two tabs shows one notification.
      const note = new Notification(item.title, {
        body: item.body,
        tag: "mergeyard " + item.key,
      });
      note.onclick = () => {
        window.focus();
        location.hash = item.hash;
        note.close();
      };
    }
  }, [snapshot]);
}

/** Turns notifications of this browser on and off. The Mac app has none. */
export function NotifyButton() {
  const [on, set] = useState(wanted);
  if (!supported) return null;
  const denied = Notification.permission === "denied";
  async function toggle() {
    const next = !on && (await Notification.requestPermission()) === "granted";
    localStorage.setItem(KEY, next ? "on" : "off");
    set(next);
  }
  return (
    <button
      aria-pressed={on}
      disabled={denied}
      title={
        denied
          ? "This browser blocks notifications for MergeYard. Allow them in its settings."
          : "Shows a notification when work waits for you while this page is open in the background"
      }
      onClick={() => void toggle()}
    >
      {on ? "Notifications on" : "Notify me"}
    </button>
  );
}

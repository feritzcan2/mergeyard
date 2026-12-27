import { useEffect, useState } from "react";

export type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
  failed?: (reason: string) => void,
) => Promise<void>;
export type Saved = { ok: boolean; text: string } | undefined;

/** Sends the change of one setting and keeps what became of it, so that the
 *  setting can say it in its own place. */
export function useSaving(send: Send) {
  const [saved, setSaved] = useState<Saved>();
  // Good news is short. A problem stays until the next try.
  useEffect(() => {
    if (!saved?.ok) return;
    const timer = setTimeout(() => setSaved(undefined), 6000);
    return () => clearTimeout(timer);
  }, [saved]);
  /** Says what went wrong. Without a text it takes that back. */
  const refuse = (text: string) =>
    setSaved(text ? { ok: false, text } : undefined);
  const save: Send = (path, body, done, conflict, failed) => {
    setSaved(undefined);
    return send(
      path,
      body,
      (value) => {
        done(value);
        setSaved({ ok: true, text: "Saved" });
      },
      conflict,
      failed ?? refuse,
    );
  };
  return [saved, save, refuse] as const;
}

export function SaveState({ saved }: { saved: Saved }) {
  return (
    <span
      className={"saveState" + (saved?.ok ? " ok" : "")}
      role={saved && !saved.ok ? "alert" : "status"}
    >
      {saved?.text}
    </span>
  );
}

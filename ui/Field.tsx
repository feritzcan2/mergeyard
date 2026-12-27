import type { ReactNode } from "react";
import { SaveState, type Saved } from "./saving";

/** A titled block of settings on the project page. */
export function Settings({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="settings" aria-label={title}>
      <h4>{title}</h4>
      {children}
    </section>
  );
}

/** One setting: its name on the left, its control on the right. Beside it
 *  stands whether the last change was saved. */
export function Field({
  label,
  saved,
  children,
}: {
  label: string;
  saved: Saved;
  children: ReactNode;
}) {
  return (
    <div className="field fieldSaves">
      <label>
        <span>{label}</span>
        {children}
      </label>
      <SaveState saved={saved} />
    </div>
  );
}

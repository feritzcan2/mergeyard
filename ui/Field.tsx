import type { ReactNode } from "react";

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

/** One setting: its name on the left, its control on the right. */
export function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

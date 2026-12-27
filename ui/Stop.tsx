import type { ReactNode } from "react";

/** Whether this part of the project is in effect. */
export type Tone = "on" | "off" | "live" | "warn";

/** One stop on the line that a commit follows through a project. */
export function Stop({
  title,
  tone,
  detail,
  controls,
  children,
}: {
  title: string;
  tone: Tone;
  detail: ReactNode;
  controls?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="stop" aria-label={title}>
      <div className="stopHead">
        <span className={"node " + tone} aria-hidden="true" />
        <div className="stopText">
          <h4>{title}</h4>
          <p>{detail}</p>
        </div>
        {controls && <div className="stopControls">{controls}</div>}
      </div>
      {children && <div className="stopBody">{children}</div>}
    </section>
  );
}

/** A stop whose settings stay folded until someone wants to change them. */
export function FoldedStop({
  title,
  tone,
  detail,
  children,
}: {
  title: string;
  tone: Tone;
  detail: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="stop" aria-label={title}>
      <details>
        <summary className="stopHead">
          <span className={"node " + tone} aria-hidden="true" />
          <span className="stopText">
            <strong>{title}</strong>
            <span>{detail}</span>
          </span>
          <span className="stopToggle" aria-hidden="true" />
        </summary>
        <div className="stopBody">{children}</div>
      </details>
    </section>
  );
}

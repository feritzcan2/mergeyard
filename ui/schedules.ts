/** Human names shared by trigger lanes, drafts and recorded runs. */
export const intervalText = (minutes: number) =>
  minutes % 60 === 0
    ? `Every ${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`
    : `Every ${minutes} minutes`;
export function scheduleText(t: {
  time?: string;
  every?: number;
  zone?: string;
  days?: string[];
}) {
  const days =
    t.days?.length && t.days.length < 7
      ? " on " + t.days.map((d) => d[0].toUpperCase() + d.slice(1)).join(", ")
      : "";
  return (
    (t.every
      ? intervalText(t.every)
      : t.time
        ? "Schedule at " + t.time
        : "Schedule") +
    days +
    (t.zone ? " (" + t.zone + ")" : "")
  );
}

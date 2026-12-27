import { useId, useState, type ReactNode } from "react";
import { GitHubApp } from "./GitHubApp";

/** The two ways to be somebody on GitHub. The chosen one opens its form. */
export function ConnectWays({
  tokens,
  refresh,
  signedOut,
}: {
  tokens: ReactNode;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const id = useId();
  const [chosen, choose] = useState("");
  const ways = [
    {
      key: "tokens",
      name: "Access tokens",
      use: "Work as a person. You paste tokens of their GitHub account.",
      form: tokens,
    },
    {
      key: "app",
      name: "GitHub App",
      use: "Work under the app’s own name, only on the repositories you install it on. Suits an organization, and one of its owners has to confirm it.",
      form: (
        <GitHubApp
          app={null}
          titled={false}
          installed={false}
          autoFocus={false}
          recheck={() => {}}
          refresh={refresh}
          signedOut={signedOut}
        />
      ),
    },
  ];
  return (
    <div
      className="connWays"
      role="radiogroup"
      aria-label="How to connect GitHub"
    >
      {ways.map((way) => (
        <div key={way.key} className="connWay">
          <label>
            <input
              type="radio"
              name={id}
              checked={chosen === way.key}
              aria-describedby={id + way.key}
              onChange={() => choose(way.key)}
            />
            <span>{way.name}</span>
            <small id={id + way.key}>{way.use}</small>
          </label>
          {chosen === way.key && way.form}
        </div>
      ))}
    </div>
  );
}

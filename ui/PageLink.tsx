import type { ComponentProps } from "react";

/**
 * A link to another page of the dashboard. A plain click opens it here. With a
 * modifier key or the middle button the browser opens it in a new tab.
 */
export function PageLink({
  open,
  ...rest
}: Omit<ComponentProps<"a">, "onClick"> & { href: string; open: () => void }) {
  return (
    <a
      {...rest}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        open();
      }}
    />
  );
}

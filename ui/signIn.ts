/** `mergeyard open` starts the page with a code that works once. It leaves the
 * address at once, so it does not stay in the history. */
export function signIn() {
  const code = location.hash.match(/^#sign-in=([0-9a-f]{32})$/)?.[1];
  if (!code) return;
  history.replaceState(null, "", location.pathname);
  window.mergeyardReady = fetch("/api/v1/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  }).then(
    () => {},
    // The page then asks for a code.
    () => {},
  );
}
/** Only there can `mergeyard open` sign this browser in. */
export const ownLinux =
  location.hostname === "127.0.0.1" && /Linux/.test(navigator.userAgent);

import "./hints.css";

/** A browser waits far longer than this before it shows a `title`. */
const WAIT = 300;
const GAP = 6;
const EDGE = 8;

/**
 * Shows the `title` of what the pointer rests on, sooner than the browser
 * does. It works for every element with a `title`, so no component has to
 * know about it.
 */
export function hints() {
  const box = document.createElement("div");
  box.className = "hint";
  box.setAttribute("role", "tooltip");
  box.hidden = true;
  document.body.append(box);
  let on: Element | undefined;
  let timer: number | undefined;

  function hide() {
    clearTimeout(timer);
    box.hidden = true;
    // The element gets its title back, unless a new one was set meanwhile.
    const text = on?.getAttribute("data-hint");
    if (on && text != null && !on.hasAttribute("title"))
      on.setAttribute("title", text);
    on?.removeAttribute("data-hint");
    on = undefined;
  }
  function show(text: string) {
    if (!on?.isConnected) return hide();
    box.textContent = text;
    box.hidden = false;
    const at = on.getBoundingClientRect();
    const { width, height } = box.getBoundingClientRect();
    const below = at.bottom + GAP;
    const fits = below + height <= innerHeight - EDGE;
    const top = fits ? below : Math.max(EDGE, at.top - GAP - height);
    const left = Math.min(at.left, innerWidth - EDGE - width);
    box.style.top = top + "px";
    box.style.left = Math.max(EDGE, left) + "px";
  }
  document.addEventListener("mouseover", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const next = target?.closest("[title], [data-hint]") ?? undefined;
    if (next === on) return;
    hide();
    const text = next?.getAttribute("title")?.trim();
    if (!next || !text) return;
    on = next;
    // Without its title the browser shows no second explanation later.
    next.setAttribute("data-hint", text);
    next.removeAttribute("title");
    timer = window.setTimeout(show, WAIT, text);
  });
  document.documentElement.addEventListener("mouseleave", hide);
  for (const end of ["mousedown", "keydown", "wheel", "scroll"])
    addEventListener(end, hide, { capture: true, passive: true });
  addEventListener("blur", hide);
}

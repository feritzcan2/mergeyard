"use strict";

(() => {
  const local = document.getElementById("local");
  const form = document.getElementById("team");
  const input = document.getElementById("url");
  const open = document.getElementById("open");
  const error = document.getElementById("error");
  const labels = {
    local: local.textContent.trim(),
    open: open.textContent.trim(),
  };
  let last = null;

  function show(message) {
    error.textContent = message || "";
    error.hidden = !message;
  }

  function busy(mode) {
    last = mode;
    local.disabled = open.disabled = input.disabled = Boolean(mode);
    local.textContent = mode === "local" ? "Starting…" : labels.local;
    open.textContent = mode === "team" ? "Opening…" : labels.open;
  }

  // Accepts only an HTTPS root address. Returns { url } or { problem }.
  function root(value) {
    const text = value.trim();
    if (!text) return { problem: "Enter the address of your team server." };
    if (/\s/.test(text))
      return { problem: "The address cannot contain spaces." };
    const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
      ? text
      : "https://" + text;
    if (!/^https:\/\//i.test(full))
      return { problem: "The address must start with https://." };
    if (/[?#]/.test(full))
      return {
        problem: "Remove everything after the server name, including ? and #.",
      };
    const rest = full.slice(8);
    const slash = rest.indexOf("/");
    if (slash !== -1 && slash !== rest.length - 1)
      return { problem: "Enter only the server address, without a path." };
    if (/[@\\]/.test(rest))
      return { problem: "The address cannot contain a user name or password." };
    let parsed;
    try {
      parsed = new URL(full);
    } catch {
      return { problem: "That is not a valid address." };
    }
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    )
      return {
        problem:
          "Enter only the server address, like https://mergeyard.example.com.",
      };
    return { url: parsed.origin };
  }

  local.addEventListener("click", () => {
    show("");
    input.removeAttribute("aria-invalid");
    busy("local");
    location.assign("/choose?mode=local");
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const result = root(input.value);
    if (result.problem) {
      input.setAttribute("aria-invalid", "true");
      show(result.problem);
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    input.value = result.url;
    show("");
    busy("team");
    location.assign("/choose?mode=team&url=" + encodeURIComponent(result.url));
    // The shell cancels this navigation; let the address be opened again.
    setTimeout(() => last === "team" && busy(null), 1500);
  });

  input.addEventListener("input", () => {
    if (input.hasAttribute("aria-invalid")) {
      input.removeAttribute("aria-invalid");
      show("");
    }
  });

  // Shell → page: show the saved team server address.
  window.setTeamServer = (url) => {
    input.value = typeof url === "string" ? url : "";
    input.removeAttribute("aria-invalid");
  };

  // Shell → page: report a failure and let the person try again.
  window.startError = (message) => {
    const mode = last;
    busy(null);
    show(String(message || "Something went wrong. Try again."));
    (mode === "team" ? input : local).focus();
  };

  window.addEventListener("pageshow", () => busy(null));
})();

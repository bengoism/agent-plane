import { el, link } from "./dom.js";
import { list, compare } from "./runs.js";
import { detail } from "./detail.js";
import { projects } from "./projects.js";

let page;
async function navigate() {
  page?.abort();
  page = new AbortController();
  const { signal } = page;
  const [, , route, id] = location.pathname.split("/");
  for (const a of document.querySelectorAll("nav a")) {
    if (a.pathname === (route === "projects" ? "/ui/projects" : "/ui")) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const main = el("main");
  document.querySelector(".page").replaceChildren(main);
  main.append(el("p", "Loading…", "muted"));
  window.scrollTo(0, 0);
  function problem() {
    if (signal.aborted) return;
    main.replaceChildren(el("h1", "Unable to load this view"), link("Return to runs", "/ui"));
  }
  const view = { projects, runs: detail, evals: compare }[route] ?? list;
  try { await view({ main, id, signal, problem }); }
  catch { problem(); }
}

document.addEventListener("click", event => {
  const a = event.target.closest("a[href]");
  if (!a || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
      a.origin !== location.origin || !/^\/ui(\/|$)/.test(a.pathname)) return;
  event.preventDefault();
  history.pushState(null, "", a.href);
  navigate();
});
window.addEventListener("popstate", navigate);
window.addEventListener("pagehide", () => page.abort());
window.addEventListener("pageshow", e => { if (e.persisted) navigate(); });
navigate();

import { api, button, el, fields, openDialog, evalLink, group, heading, link, request, search, status } from "./dom.js";
import { dur, money, stamp, title, tok } from "./format.js";

const statuses = ["running", "completed", "failed", "cancelled", "budget_exceeded"];
const failed = r => ["failed", "budget_exceeded"].includes(r.status);

export function budget(run, always = false) {
  const cost = run.usage.costUsdNanos;
  const hot = cost >= 0.8 * run.maxUsdNanos;
  const node = el("span", money(cost), hot ? "err" : "");
  node.title = "$" + run.costUsd + " of " + money(run.maxUsdNanos);
  if (always || hot) node.append(el("small", " of " + money(run.maxUsdNanos)));
  return node;
}

function row(run) {
  const item = group("rl");
  const name = el("span", "", "name");
  const task = link(title(run), "/ui/runs/" + encodeURIComponent(run.id));
  task.className = "ttl";
  task.title = run.id;
  name.append(task);
  if (run.evalGroupId) name.append(evalLink(run.evalGroupId));
  name.append(el("small", run.project));
  const cost = budget(run);
  cost.classList.add("r", "cost");
  const model = el("span", run.model + " · " + run.harness, "m");
  model.title = model.textContent + " · " + tok(run.usage.inputTokens + run.usage.outputTokens) + " tokens";
  const date = new Date(run.createdAt);
  const started = el("span", date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("en-GB", { timeStyle: "short" })
    : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" }), "r m started");
  started.title = stamp(run.createdAt);
  if (failed(run)) item.classList.add("bad");
  item.append(name, status(run.status), model, el("span", dur(run.durationMs), "r dur"), cost, started);
  return item;
}

function startDialog(models, signal) {
  const dialog = openDialog("New run", signal);
  const form = el("form");
  form.autocomplete = "off";
  const field = fields(form);
  const harness = field("harness", "Harness", "agy", "", Object.keys(models));
  const model = field("model", "Model", "", "", []);
  harness.onchange = () => model.replaceChildren(...models[harness.value].map(id => new Option(id, id)));
  harness.onchange();
  const key = field("projectKey", "Project API key", "", "password");
  key.required = true;
  key.autocomplete = "new-password";
  key.parentElement.className = "wide";
  const prompt = field("prompt", "Prompt", "", "textarea");
  prompt.parentElement.className = "wide";
  prompt.rows = 4;
  prompt.required = true;
  const max = field("maxUsd", "Stop threshold · USD", "0.25", "number");
  max.min = max.step = "0.01";
  max.required = true;
  const timeout = field("timeout", "Timeout · seconds", "60", "number");
  timeout.min = "1";
  timeout.max = "2147483";
  timeout.required = true;
  const error = el("div", "", "wide error");
  error.setAttribute("role", "alert");
  const submit = el("button", "Start run", "primary");
  form.append(el("small", "This run uses the project’s environment and may incur charges.", "wide"),
    error, group("actions wide", button("Cancel", () => dialog.close()), submit));
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    const maxUsd = max.valueAsNumber;
    const budget = { maxUsd, softWarnUsd: Math.round(maxUsd * 8e8) / 1e9, timeoutMs: timeout.valueAsNumber * 1000 };
    try {
      // The admin session cannot submit runs. Use the project credential once.
      const response = await fetch("/v1/runs", { method: "POST", signal, redirect: "error", credentials: "omit",
        headers: { authorization: "Bearer " + key.value.trim(), "content-type": "application/json" },
        body: JSON.stringify({ harness: harness.value, model: model.value, prompt: prompt.value, budget }) });
      const reply = await response.json();
      if (!response.ok) throw new Error(reply.error ?? "Request failed");
      if (dialog.open && !signal.aborted) location.assign("/ui/runs/" + encodeURIComponent(reply.runId));
    } catch (e) {
      error.textContent = e.message;
      submit.disabled = false;
    } finally { key.value = ""; }
  };
  dialog.append(form);
  dialog.showModal();
}

export async function list({ main, signal, problem }) {
  const params = new URLSearchParams(location.search);
  const lead = el("p", "", "lead");
  const grid = group("runs");
  let items = [], version = 0;
  const query = search("Search runs", () => {
    const value = query.value.trim();
    const group = /^eval:([\w-]{1,80})$/.exec(value)?.[1];
    if (value && !group) params.set("q", value);
    else params.delete("q");
    if (group || params.has("evalGroupId")) update("evalGroupId", group);
    else {
      history.replaceState(null, "", "/ui?" + params);
      render();
    }
  });
  query.title = "Search recent runs or enter eval:group-id";
  query.value = params.has("evalGroupId") ? "eval:" + params.get("evalGroupId") : params.get("q") ?? "";
  const form = group("tools", query);

  function update(key, value) {
    if (value) params.set(key, value);
    else params.delete(key);
    history.replaceState(null, "", "/ui?" + params);
    load().catch(problem);
  }

  function render() {
    const text = (params.get("q") ?? "").toLowerCase();
    const rows = items.filter(r => [title(r), r.id, r.project, r.harness, r.model, r.evalGroupId]
      .some(v => v?.toLowerCase().includes(text)));
    const spent = rows.reduce((total, r) => total + r.usage.costUsdNanos, 0);
    const running = rows.filter(r => r.status === "running").length, bad = rows.filter(failed).length;
    lead.replaceChildren(el("b", rows.length + (rows.length === 1 ? " run" : " runs")), " · ",
      el("b", running + " running", running ? "live" : ""), " · ",
      el("b", bad + " need attention", bad ? "err" : ""), " · " + money(spent) + " spent");
    grid.replaceChildren(group("rl h", "Task", "Status", "Model", ...["Duration", "Cost", "Started"].map(v => el("span", v, "r"))),
      ...rows.map(row));
    if (!rows.length) grid.append(el("p", "No runs match these filters.", "empty"));
  }

  async function load() {
    const current = ++version;
    const filters = new URLSearchParams(params);
    filters.delete("q");
    const { runs, projects, models } = await request(api + "runs?" + filters, signal);
    if (current !== version || signal.aborted) return;
    if (form.childElementCount === 1) {
      launch.disabled = false;
      launch.onclick = () => startDialog(models, signal);
      for (const [key, values] of [["status", statuses], ["harness", Object.keys(models)], ["project", projects]]) {
        const select = el("select");
        select.setAttribute("aria-label", key);
        select.append(new Option("All " + (key === "status" ? "statuses" : key === "harness" ? "harnesses" : "projects"), ""),
          ...values.map(v => new Option(v.replaceAll("_", " "), v)));
        select.value = params.get(key) ?? "";
        select.onchange = () => update(key, select.value);
        form.append(select);
      }
    }
    items = runs;
    render();
  }

  const launch = button("New run", null, "primary");
  launch.disabled = true;
  main.replaceChildren(heading("Runs", launch), lead, form, grid);
  await load();
  if (signal.aborted) return;
  const timer = setInterval(() => { if (!document.hidden) load().catch(problem); }, 5000);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

export async function compare({ main, id, signal }) {
  const { runs } = await request(api + "evals/" + id, signal);
  const grid = group("compare");
  main.replaceChildren(link("← Runs", "/ui"), heading("A/B comparison"), el("p", id, "muted"), grid);
  const baseline = runs.at(-1);
  if (!baseline) grid.append(el("p", "No runs in this group."));
  for (const r of runs.reverse()) {
    const cost = r.usage.costUsdNanos - baseline.usage.costUsdNanos;
    const latency = r.durationMs - baseline.durationMs;
    const diff = (value, format) => (value < 0 ? "−" : "+") + format(Math.abs(value));
    grid.append(group("variant", group("context", r.project, r.harness, status(r.status)),
      link(r.model, "/ui/runs/" + encodeURIComponent(r.id)),
      el("p", [dur(r.durationMs), money(r.usage.costUsdNanos), tok(r.usage.inputTokens) + " in",
        tok(r.usage.outputTokens) + " out", r.toolCalls + " calls"].join(" · ")),
      el("p", r === baseline ? "Baseline" : diff(cost, money) + " / " + diff(latency, dur) + " vs baseline", "muted"),
      el("small", "Final response"), el("p", r.finalText ?? r.errorMessage ?? "No response yet.")));
  }
}

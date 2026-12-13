const main = document.querySelector("main");
const [, , route, id] = location.pathname.split("/");
const api = "/v1/admin/";
const statuses = ["running", "completed", "failed", "cancelled", "budget_exceeded"];
const fmt = new Intl.NumberFormat("en-US");
const tokens = r => fmt.format(r.usage.inputTokens + r.usage.outputTokens);
const money = n => "$" + Math.floor(n / 1e9) + "." + String(n % 1e9).padStart(9, "0");
const time = ms => (ms / 1000).toFixed(2) + " s";
const stamp = ts => new Date(ts).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "medium" });
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function group(cls, ...children) {
  const box = el("div", undefined, cls);
  box.append(...children.map(v => typeof v === "string" ? el("span", v) : v));
  return box;
}
function link(text, path) {
  const a = el("a", text);
  a.href = path;
  return a;
}
function status(s) {
  return el("span", s.replaceAll("_", " "), "status " + s);
}
function metric(label, value) {
  return group("metric", el("small", label), el("strong", value));
}
async function request(path, method = "GET") {
  const result = await fetch(api + path, { method, headers: { "x-inspector": "1" } });
  if (!result.ok) throw new Error("Request failed");
  return result.json();
}
function problem() {
  main.replaceChildren(el("h1", "Unable to load this view"), link("Return to runs", "/ui"));
}
function heading(title, ...extra) {
  return group("heading", el("h1", title), ...extra);
}
const evalLink = name => link(name, "/ui/evals/" + encodeURIComponent(name));
const runLink = r => link(r.model, "/ui/runs/" + encodeURIComponent(r.id));

async function list() {
  const form = el("div", undefined, "filters");
  const count = el("span", "", "count");
  const grid = el("div", undefined, "panel");
  const params = new URLSearchParams(location.search);
  let generation = 0;
  let timer;
  async function load() {
    const current = ++generation;
    const query = new URLSearchParams(params);
    const invalid = query.has("evalGroupId") && !/^[\w-]{1,80}$/.test(query.get("evalGroupId"));
    if (invalid) query.delete("evalGroupId");
    const { runs, projects } = await request("runs?" + query);
    if (current !== generation) return;
    if (!form.childElementCount) {
      for (const [k, title, values] of [
        ["project", "Project", projects], ["harness", "Harness", ["codex", "claude-sdk", "anthropic-managed"]],
        ["status", "Status", statuses], ["evalGroupId", "Eval group"],
      ]) {
        const label = el("label", title);
        const field = el(values ? "select" : "input");
        if (values) {
          field.append(new Option("All", ""), ...values.map(v => new Option(v, v)));
        } else field.placeholder = "Group ID";
        field.value = params.get(k) ?? "";
        field.oninput = () => {
          if (field.value) params.set(k, field.value);
          else params.delete(k);
          history.replaceState(null, "", "/ui?" + params);
          clearTimeout(timer);
          timer = setTimeout(() => load().catch(problem), values ? 0 : 300);
        };
        label.append(field);
        form.append(label);
      }
    }
    if (invalid) {
      count.textContent = "";
      grid.replaceChildren(el("p", "Use letters, numbers, underscores or hyphens for the group ID.", "empty"));
      return;
    }
    count.textContent = runs.length + (runs.length === 1 ? " run" : " runs");
    grid.replaceChildren(group("row columns", ...["Project", "Model / harness", "Status", "Duration", "Tokens", "Cost · USD", "Eval group"].map(v => el("small", v))));
    for (const r of runs) {
      const row = group("row", el("strong", r.project),
        group("model", runLink(r), el("small", r.harness), el("small", stamp(r.createdAt))),
        status(r.status), metric("Duration", time(r.durationMs)), metric("Tokens", tokens(r)),
        metric("Cost · USD", "$" + r.costUsd), r.evalGroupId ? evalLink(r.evalGroupId) : el("span", "—"));
      grid.append(row);
    }
    if (!runs.length) grid.append(el("p", "No runs match these filters.", "empty"));
  }
  main.replaceChildren(heading("Runs", count), form, grid);
  await load();
  setInterval(() => { if (!document.hidden) load().catch(problem); }, 5000);
}

function stats(r) {
  return group("stats", metric("Duration", time(r.durationMs)), metric("Input", fmt.format(r.usage.inputTokens)),
    metric("Output", fmt.format(r.usage.outputTokens)), metric("Tools", r.toolCalls), metric("Cost · USD", money(r.usage.costUsdNanos)));
}

async function detail() {
  const path = "runs/" + id;
  let run = await request(path);
  const title = heading(run.model);
  const summary = group("panel");
  const timeline = group("panel timeline");
  const stop = el("button", "Cancel run");
  stop.onclick = async () => {
    stop.disabled = true;
    try { await request(path + "/cancel", "POST"); }
    catch { stop.textContent = "Could not cancel"; }
  };
  function render() {
    const bar = el("progress");
    bar.max = run.maxUsdNanos;
    bar.value = run.usage.costUsdNanos;
    bar.setAttribute("aria-label", "Budget spent");
    title.replaceChildren(el("h1", run.model), status(run.status));
    if (run.status === "running") title.append(stop);
    summary.replaceChildren(stats(run), group("budget", bar, el("small", money(bar.max) + " limit")));
  }
  render();
  const context = group("context", link("Runs", "/ui"), run.project, run.harness, run.profile);
  if (run.evalGroupId) context.append(evalLink(run.evalGroupId));
  main.replaceChildren(context, title, el("p", run.id, "muted"), summary,
    group("heading", el("h2", "Timeline"), link("Download trace ↓", api + path + "/trace")), timeline);
  const stream = new EventSource(api + path + "/events");
  window.addEventListener("pagehide", () => stream.close());
  stream.onmessage = async ({ data }) => {
    const event = JSON.parse(data);
    const { type, seq, ts, durationMs } = event;
    const description = event.tool ?? event.text ?? event.message ?? event.state ?? event.outcome ??
      (event.usage ? tokens(event) + " tokens · " + money(event.usage.costUsdNanos) : "");
    const info = el("details");
    const header = el("summary", type);
    if (durationMs !== undefined) header.append(el("small", time(durationMs)));
    if (event.ok === false) header.append(el("small", "Failed"));
    info.append(header, el("pre", JSON.stringify(event, (key, value) => {
      if (key !== "payload" || typeof value !== "string") return value;
      try { return JSON.parse(value); } catch { return value; }
    }, 2)));
    timeline.append(group("event", el("small", ts.slice(11, 23)), group("payload", info, el("p", description))));
    if (seq <= run.lastSeq) {
      if (seq === run.lastSeq && run.status !== "running") stream.close();
      return;
    }
    if (type === "usage") run.usage = event.usage;
    if (type === "tool.started") run.toolCalls++;
    if (type === "run.completed") {
      stream.close();
      run = await request(path).catch(() => ({ ...run, status: event.outcome, durationMs }));
    }
    render();
  };
  const timer = setInterval(() => {
    if (run.status !== "running") return clearInterval(timer);
    run.durationMs += 1000;
    render();
  }, 1000);
}

async function compare() {
  const { runs } = await request("evals/" + id);
  const grid = group("compare");
  main.replaceChildren(link("← Runs", "/ui"), heading("A/B comparison"), el("p", id, "muted"), grid);
  const baseline = runs.at(-1);
  if (!baseline) grid.append(el("p", "No runs in this group."));
  for (const r of runs.reverse()) {
    const cost = r.usage.costUsdNanos - baseline.usage.costUsdNanos;
    const latency = r.durationMs - baseline.durationMs;
    const diff = (value, format) => (value < 0 ? "−" : "+") + format(Math.abs(value));
    grid.append(group("panel variant",
      group("context", r.project, r.harness, status(r.status)),
      group("heading", runLink(r)), stats(r),
      el("p", r === baseline ? "Baseline" : diff(cost, money) + "   /   " + diff(latency, time) + " vs baseline", "delta"),
      el("small", "Final response"), el("p", r.finalText ?? r.errorMessage ?? "No response yet.")));
  }
}

(route === "runs" ? detail() : route === "evals" ? compare() : list()).catch(problem);

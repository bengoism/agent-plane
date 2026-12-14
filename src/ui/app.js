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

const projectsPath = "/v1/projects";
const projectApi = (path = "", method, data) => adminApi(projectsPath + path, method, data);
async function adminApi(path, method = "GET", data) {
  const result = await fetch(path, { method, body: JSON.stringify(data),
    headers: { "content-type": "application/json", "x-inspector": "1" } });
  const reply = await result.json();
  if (!result.ok) throw new Error(reply.error ?? "Request failed");
  return reply;
}

function button(label, action, cls = "secondary") {
  const node = el("button", label, cls);
  node.type = "button";
  node.onclick = action;
  return node;
}

function modal(title) {
  const dialog = el("dialog");
  const heading = el("h2", title);
  heading.id = "dialog-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  dialog.append(heading);
  function clear() {
    window.removeEventListener("pagehide", clear);
    dialog.onclose = null;
    dialog.replaceChildren();
    dialog.remove();
  }
  dialog.onclose = clear;
  window.addEventListener("pagehide", clear, { once: true });
  document.body.append(dialog);
  return dialog;
}

function showSecrets(reply) {
  const dialog = modal("Save your credentials");
  dialog.append(el("p", "These values are shown once. Save them before closing this window."));
  for (const [label, key] of [["API key", "apiKey"], ["Webhook secret", "webhookSecret"]]) {
    if (!reply[key]) continue;
    const value = el("code", reply[key]);
    const copy = button("Copy", async () => {
      try {
        await navigator.clipboard.writeText(value.textContent);
        copy.textContent = "Copied";
      } catch { copy.textContent = "Select and copy manually"; }
    });
    dialog.append(el("small", label), group("credential", value, copy));
  }
  dialog.append(button("Close", () => dialog.close(), "primary"));
  dialog.showModal();
}

function rotate(p, webhook) {
  const title = webhook ? "Rotate webhook secret" : "Rotate API key";
  const dialog = modal(title);
  const error = el("p", "", "error");
  const confirm = button(title, async () => {
    confirm.disabled = true;
    try {
      const action = webhook ? "rotate-webhook-secret" : "rotate-key";
      const result = await projectApi("/" + p.slug + "/" + action, "POST");
      dialog.close();
      showSecrets(result);
      projects().catch(problem);
    } catch (e) {
      error.textContent = e.message;
      confirm.disabled = false;
    }
  }, "primary");
  dialog.append(el("p", "The current credential for " + p.slug + " will stop working immediately."), error,
    group("actions", button("Cancel", () => dialog.close()), confirm));
  dialog.showModal();
}

function fields(form) {
  return function field(key, label, value, type = "text", values) {
    const wrap = el("label", label);
    const input = el(values ? "select" : type === "textarea" ? "textarea" : "input");
    if (values) input.append(...values.map(v => new Option(v, v)));
    else if (type !== "textarea") input.type = type;
    input.name = key;
    input.value = value ?? "";
    wrap.append(input);
    form.append(wrap);
    return input;
  };
}

function editProject(environments, p) {
  const dialog = modal(p ? "Edit " + p.slug : "New project");
  const form = el("form");
  form.autocomplete = "off";
  const field = fields(form);
  if (!p) {
    const slug = field("slug", "Slug", "");
    slug.pattern = "[a-z0-9][a-z0-9\\-]{1,48}";
    slug.required = true;
    slug.placeholder = "example-team";
  }
  const name = field("name", "Project name", p?.name);
  name.required = true;
  name.maxLength = 120;
  const profile = field("defaultProfile", "Environment", "", "", []);
  profile.parentElement.className = "wide";
  for (const e of environments) {
    if (e.enabled && e.runnerAvailable) {
      const shell = e.allowShell ? "shell on" : "shell off";
      profile.append(new Option([e.slug, shell, e.egressMode, e.resourceTier].join(" · "), e.slug));
    }
  }
  if (p && !Array.from(profile.options).some(o => o.value === p.defaultProfile)) {
    profile.append(new Option(p.defaultProfile + " · unavailable", p.defaultProfile));
  }
  if (p) profile.value = p.defaultProfile;
  else if (!profile.options.length) profile.append(new Option("No available runner", ""));
  else if (profile.querySelector('option[value="minimal"]')) profile.value = "minimal";
  profile.required = true;
  if (p) field("status", "Status", p.status, "", ["active", "suspended"]);
  const budget = field("monthlyBudgetUsd", "Monthly limit · USD", p?.monthlyBudgetUsd, "number");
  budget.min = "0.000000001";
  budget.step = "0.000000001";
  budget.placeholder = "Unlimited";
  field("webhookUrl", "Webhook URL", p?.webhookUrl, "url").placeholder = "https://…";
  const urls = field("mcpUrls", "Allowed MCP URLs · one per line", p?.mcpUrls.join("\n"), "textarea");
  urls.parentElement.className = "wide";
  urls.placeholder = "https://…";
  form.append(el("h3", "Provider credentials", "wide"));
  if (p) form.append(el("small", "Leave blank to keep saved values. Select Clear to remove one.", "wide"));
  const credentials = [
    ["codexApiKey", "Codex API key"], ["anthropicApiKey", "Anthropic API key"],
    ["managedAgentId", "Managed agent ID"], ["managedEnvironmentId", "Managed environment ID"],
  ];
  for (const [key, title] of credentials) {
    const input = field(key, title, "", "password");
    input.autocomplete = "new-password";
    if (p) {
      const clear = el("input");
      clear.type = "checkbox";
      clear.name = "clear-" + key;
      clear.onchange = () => { input.disabled = clear.checked; };
      const label = el("label");
      label.append(clear, " Clear");
      input.parentElement.append(label);
    }
  }
  const error = el("div", "", "wide error");
  error.setAttribute("role", "alert");
  const submit = el("button", p ? "Save changes" : "Create project", "primary");
  form.append(error, group("actions wide", button("Cancel", () => dialog.close()), submit));
  form.onsubmit = async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const providerKeys = {};
    for (const [key] of credentials) {
      if (data["clear-" + key]) providerKeys[key] = null;
      else if (data[key]) providerKeys[key] = data[key];
      delete data[key];
      delete data["clear-" + key];
    }
    if (Object.keys(providerKeys).length) data.providerKeys = providerKeys;
    data.mcpUrls = data.mcpUrls.split("\n").map(v => v.trim()).filter(Boolean);
    if (data.monthlyBudgetUsd) data.monthlyBudgetUsd = Number(data.monthlyBudgetUsd);
    for (const key of ["webhookUrl", "monthlyBudgetUsd"]) {
      if (data[key] === "") {
        if (p) data[key] = null;
        else delete data[key];
      }
    }
    if (p) {
      // A stale browser tab must never reinstate an unrelated setting.
      for (const key of Object.keys(data)) {
        if (JSON.stringify(data[key]) === JSON.stringify(p[key])) delete data[key];
      }
      if (!Object.keys(data).length) return dialog.close();
    }
    submit.disabled = true;
    try {
      const result = await projectApi(p ? "/" + p.slug : "", p ? "PATCH" : "POST", data);
      dialog.close();
      if (!p) showSecrets(result);
      projects().catch(problem);
    } catch (e) {
      error.textContent = e.message;
      submit.disabled = false;
    }
  };
  dialog.append(form);
  dialog.showModal();
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 9 });
async function projects() {
  const [{ projects: items }, { environments }] = await Promise.all([projectApi(), adminApi("/v1/environments")]);
  const grid = group("compare");
  main.replaceChildren(heading("Projects", button("New project", () => editProject(environments), "primary")), grid);
  if (!items.length) grid.append(el("p", "Create a project to issue your first API key.", "empty panel"));
  for (const p of items) {
    const { codexByok, anthropicByok, anthropicManaged } = p.providers;
    const spend = usd.format(p.monthSpendUsd);
    const card = group("panel project",
      group("heading", el("h2", p.name), status(p.status), button("Edit", () => editProject(environments, p))),
      group("context", link(p.slug, "/ui?project=" + encodeURIComponent(p.slug)), p.defaultProfile,
        el("code", p.apiKeyPrefix ? p.apiKeyPrefix + "…" : "No prefix")),
      group("providers", metric("Codex", codexByok ? "BYOK" : "Platform"),
        metric("Anthropic", anthropicByok ? "BYOK" : "Platform"), metric("Managed", anthropicManaged ? "Configured" : "Off")),
      metric("This month · UTC", spend + (p.monthlyBudgetUsd ? " of " + usd.format(p.monthlyBudgetUsd) : " · No limit")));
    if (p.monthlyBudgetUsd) {
      const progress = el("progress");
      progress.setAttribute("aria-label", "Monthly spending");
      progress.max = p.monthlyBudgetUsd;
      progress.value = p.monthSpendUsd;
      card.append(progress);
    }
    card.append(metric("Allowed MCP URLs", p.mcpUrls.join("\n") || "None"), metric("Webhook", p.webhookUrl || "Off"),
      group("actions", button("Rotate API key", () => rotate(p, false)),
        button("Rotate webhook secret", () => rotate(p, true))));
    grid.append(card);
  }
  const catalog = group("compare");
  main.append(group("heading", el("h2", "Environments"), button("New environment", () => editEnvironment())),
    el("p", "Cloudflare enforces HTTPS policy and resource tiers. On Docker and local hosts, configure network and resource limits separately.", "muted"),
    catalog);
  for (const e of environments) {
    const state = !e.enabled ? "disabled" : e.runnerAvailable ? "configured" : "no runner";
    catalog.append(group("panel project",
      group("heading", el("h2", e.name), status(state), button("Edit", () => editEnvironment(e))),
      group("context", e.slug, "Image " + e.imageRef, e.resourceTier, status(e.allowShell ? "shell_on" : "shell_off")),
      metric("HTTPS access", e.egressMode === "restricted"
        ? ["Provider and turn MCP origins", ...e.allowedHosts].join("\n") : "Unrestricted")));
  }
}

function editEnvironment(e) {
  const dialog = modal(e ? "Edit " + e.slug : "New environment");
  const form = el("form");
  const field = fields(form);
  if (!e) field("slug", "Slug", "").required = true;
  field("name", "Name", e?.name).required = true;
  field("imageRef", "Image reference", e?.imageRef).required = true;
  field("resourceTier", "Resource tier", e?.resourceTier ?? "standard-1", "", ["standard-1", "standard-2", "standard-3"]);
  field("enabled", "Status", e?.enabled === false ? "Disabled" : "Enabled", "", ["Enabled", "Disabled"]);
  const shell = field("allowShell", "Allow shell and file writes ", "on", "checkbox");
  shell.checked = e?.allowShell ?? false;
  form.append(el("small", "Trusted projects only. Shell commands run as the runner user and can access credentials."));
  const mode = field("egressMode", "HTTPS access", e?.egressMode ?? "restricted", "", ["restricted", "unrestricted"]);
  const hosts = field("allowedHosts", "Additional HTTPS hosts · one per line", e?.allowedHosts.join("\n"), "textarea");
  hosts.placeholder = "docs.example.org";
  hosts.parentElement.className = "wide";
  mode.onchange = () => { hosts.disabled = mode.value === "unrestricted"; };
  mode.onchange();
  const error = el("div", "", "wide error");
  error.setAttribute("role", "alert");
  const submit = el("button", e ? "Save changes" : "Create environment", "primary");
  form.append(el("small", "Changes apply to all projects using this environment on their next turn.", "wide"),
    error, group("actions wide", button("Cancel", () => dialog.close()), submit));
  form.onsubmit = async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    data.enabled = data.enabled === "Enabled";
    data.allowShell = shell.checked;
    if (!hosts.disabled) data.allowedHosts = hosts.value.split("\n").map(v => v.trim()).filter(Boolean);
    if (e) {
      for (const key of Object.keys(data)) {
        if (JSON.stringify(data[key]) === JSON.stringify(e[key])) delete data[key];
      }
      if (!Object.keys(data).length) return dialog.close();
    }
    submit.disabled = true;
    try {
      await adminApi("/v1/environments" + (e ? "/" + e.slug : ""), e ? "PATCH" : "POST", data);
      dialog.close();
      projects().catch(problem);
    } catch (failure) {
      error.textContent = failure.message;
      submit.disabled = false;
    }
  };
  dialog.append(form);
  dialog.showModal();
}

document.querySelector(route === "projects" ? 'nav a[href="/ui/projects"]' : "nav a:not(.brand)").setAttribute("aria-current", "page");
(route === "projects" ? projects() : route === "runs" ? detail() : route === "evals" ? compare() : list()).catch(problem);

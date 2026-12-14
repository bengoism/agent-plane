import { button, copy, el, group, heading, link, metric, request, status } from "./dom.js";

export function projects({ main, signal, problem }) {
  const content = group("projects");
  main.replaceChildren(content);
  const adminApi = (path, method, data) => request(path, signal, method, data);
  const projectApi = (path = "", method, data) => adminApi("/v1/projects" + path, method, data);

  function modal(title) {
    const dialog = el("dialog");
    const heading = el("h2", title);
    heading.id = "dialog-title";
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.append(heading);
    function clear() {
      signal.removeEventListener("abort", clear);
      dialog.onclose = null;
      dialog.replaceChildren();
      dialog.remove();
    }
    dialog.onclose = clear;
    signal.addEventListener("abort", clear, { once: true });
    document.body.append(dialog);
    return dialog;
  }

  function showSecrets(reply) {
    const dialog = modal("Save your credentials");
    dialog.append(el("p", "These values are shown once. Save them before closing this window."));
    for (const [label, key] of [["API key", "apiKey"], ["Webhook secret", "webhookSecret"]]) {
      if (!reply[key]) continue;
      const value = el("code", reply[key]);
      const copyButton = button("Copy", () => copy(value.textContent, copyButton));
      dialog.append(el("small", label), group("credential", value, copyButton));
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
        if (signal.aborted) return;
        dialog.close();
        showSecrets(result);
        load().catch(problem);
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
        if (signal.aborted) return;
        dialog.close();
        if (!p) showSecrets(result);
        load().catch(problem);
      } catch (e) {
        error.textContent = e.message;
        submit.disabled = false;
      }
    };
    dialog.append(form);
    dialog.showModal();
  }

  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 9 });
  async function load() {
    const [{ projects: items }, { environments }] = await Promise.all([projectApi(), adminApi("/v1/environments")]);
    const grid = group("compare");
    content.replaceChildren(heading("Projects", button("New project", () => editProject(environments), "primary")), grid);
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
      if (p.monthlyBudgetUsd && p.monthSpendUsd >= 0.8 * p.monthlyBudgetUsd) card.lastChild.classList.add("err");
      card.append(metric("Allowed MCP URLs", p.mcpUrls.join("\n") || "None"), metric("Webhook", p.webhookUrl || "Off"),
        group("actions", button("Rotate API key", () => rotate(p, false)),
          button("Rotate webhook secret", () => rotate(p, true))));
      grid.append(card);
    }
    const catalog = group("compare");
    content.append(group("heading", el("h2", "Environments"), button("New environment", () => editEnvironment())),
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
        if (signal.aborted) return;
        dialog.close();
        load().catch(problem);
      } catch (failure) {
        error.textContent = failure.message;
        submit.disabled = false;
      }
    };
    dialog.append(form);
    dialog.showModal();
  }

  return load();
}

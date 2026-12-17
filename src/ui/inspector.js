import { button, copy, el, evalLink, group } from "./dom.js";
import { clock, dur, money, pct, stamp, title, tok } from "./format.js";

function table(rows) {
  const node = el("table", "", "kv");
  for (const [label, value] of rows) {
    const row = node.insertRow();
    row.insertCell().append(label);
    row.insertCell().append(value);
  }
  return node;
}

function block(label, value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const heading = el("h3", label);
  const action = button("Copy", () => copy(text, action));
  heading.append(action);
  return group("", heading, el("pre", text));
}

export function threadDetails(s) {
  const name = s.agentType && s.agentType !== s.title ? s.title + " · " + s.agentType : s.title;
  const stats = [dur(s.duration)];
  if (s.usage) {
    stats.push(money(s.usage.costUsdNanos), tok(s.usage.inputTokens) + " in", tok(s.usage.outputTokens) + " out");
  }
  return [name, stats.join(" · ")];
}

function details(body, run, model, jump) {
  const { usage, tools, threads, cache } = model;
  const cost = usage.costUsdNanos, limit = run.maxUsdNanos;
  body.append(el("h2", title(run)), el("p", "Started " + stamp(run.createdAt), "imeta"),
    el("h3", "Usage"), table([
      ["Cost", money(cost) + " of " + money(limit) + " (" + pct(cost, limit) + ")"],
      ["Input tokens", tok(usage.inputTokens)], ["Read from cache", tok(usage.cachedInputTokens) + " (" + cache + ")"],
      ["Cache writes", tok(usage.cacheWriteInputTokens)], ["Output tokens", tok(usage.outputTokens)],
    ]), el("h3", "Threads"), table([
      ["Main agent", dur(run.durationMs)],
      ...threads.map(s => {
        const [name, stats] = threadDetails(s);
        return [button(name, () => jump(s.id)), stats];
      }),
    ]));
  if (threads.some(s => s.usage)) body.append(el("p", "Thread costs use observed tokens. Background counts may be partial.", "imeta"));
  if (tools.size) {
    const rows = [...tools].sort((a, b) => b[1].duration - a[1].duration);
    body.append(el("h3", "Tools"), table(rows.map(([name, stats]) => [
      name, stats.count + "× · " + dur(stats.duration) + (stats.failed ? " · " + stats.failed + " failed" : ""),
    ])));
  }
  const session = [["Run ID", run.id], ["Project", run.project], ["Harness", run.harness], ["Model", run.model],
    ["Environment", run.profile]];
  if (run.externalSessionId) session.push([run.harness === "google-managed" ? "Interaction ID" : "Session ID", run.externalSessionId]);
  if (run.externalEnvironmentId) session.push(["Environment ID", run.externalEnvironmentId]);
  if (run.evalGroupId) session.push(["Eval", evalLink(run.evalGroupId)]);
  body.append(el("h3", "Session"), table(session));
  if (run.metadata && Object.keys(run.metadata).length) body.append(block("Metadata", run.metadata));
}

export function inspect(selection, run, model, jump) {
  const body = group("inspection");
  if (selection === "run") {
    details(body, run, model, jump);
  } else if (selection.frame !== undefined) {
    body.append(el("h2", selection.label, "mono"), block("Frame " + selection.number, selection.frame));
  } else if (selection.path !== undefined) {
    body.append(el("h2", "Artifact"), block("File path", selection.path));
  } else {
    const s = selection;
    body.append(el("h2", s.title, s.tool && !s.agent ? "mono" : ""));
    const info = ["#" + s.seq, clock(s.start), dur(s.duration)];
    if (s.cost != null) info.push(money(s.cost));
    if (s.running) info.push("Running");
    else if (s.failed) info.push("Failed");
    else if (s.tool && (s.incomplete || s.end == null)) info.push("Incomplete");
    body.append(el("p", info.join(" · "), "imeta" + (s.failed ? " err" : "")));
    if (s.parent) {
      const parent = model.threads.find(t => t.id === s.parent);
      body.append(button("In " + parent.title, () => jump(parent.id), "imeta"));
    }
    if (s.mcp) body.append(el("p", s.server + " · HTTP " + s.mcp.httpStatus + " · " + dur(s.mcp.durationMs), "imeta"));
    if (s.agentType) body.append(el("p", s.agentType, "imeta"));
    if (s.input !== undefined) body.append(block("Input", s.input));
    if (s.output !== undefined) body.append(block(s.agent ? "Result" : "Output", s.output));
    if (s.callId) body.append(block("Call ID", s.callId));
  }
  return body;
}

import { money, parse, pct } from "./format.js";

const families = new Map([
  ["bash", "bash"], ["run_command", "bash"], ["command_execution", "bash"], ["read", "read"], ["grep", "read"], ["glob", "read"],
  ["edit", "edit"], ["write", "edit"], ["multiedit", "edit"],
]);
const labels = new Map([["bash", "commands"], ["read", "reads"], ["edit", "edits"], ["mcp", "MCP calls"]]);
const firstText = (...values) => values.find(v => typeof v === "string" && v.trim());

function toolInfo(event) {
  const match = /^mcp__(.+?)__(.+)$/.exec(event.tool);
  const server = event.server || match?.[1];
  const tool = firstText(match?.[2], event.tool) ?? "Tool";
  const name = tool.toLowerCase();
  const family = server ? "mcp" : families.get(name) || name;
  const input = parse(event.payload);
  const title = server ? server + " · " + tool : firstText(input?.command, input?.CommandLine, input?.pattern, input?.file_path,
    input?.path, input, tool);
  return { family, tool, server, title, input, kind: server ? "mcp" : family === "bash" ? "bash" : name };
}

function group(steps) {
  const rows = [];
  for (let i = 0; i < steps.length;) {
    const first = steps[i++];
    if (!first.family) {
      rows.push(first);
      continue;
    }
    const children = [first];
    while (steps[i]?.family === first.family && steps[i].turn === first.turn) children.push(steps[i++]);
    if (children.length < 3) {
      rows.push(...children);
      continue;
    }
    const failed = children.filter(s => s.failed).length;
    const names = children.slice(0, 3).map(s => first.family === "bash"
      ? s.title.split(/\s+/).slice(0, 2).join(" ") : s.title.split("/").slice(-2).join("/"));
    if (children.length > 3) names.push("+" + (children.length - 3));
    rows.push({
      id: "g" + first.id, group: true, children, start: first.start, kind: first.family,
      title: children.length + " " + (labels.get(first.family) ?? first.family + " calls"),
      failed, note: names.join(", "), running: children.some(s => s.running),
      duration: children.reduce((sum, s) => sum + s.duration, 0),
      cost: children.reduce((sum, s) => sum + (s.cost ?? 0), 0),
    });
  }
  return rows;
}

// The proxy has no call ID. Prefer the matching request interval, including
// a late close notification, without consuming unrelated discovery traffic.
function correlate(steps, requests) {
  const calls = steps.filter(s => s.server);
  for (const { event, time, turn } of requests) {
    let best, distance = Infinity;
    for (const s of calls) {
      if (s.turn !== turn || s.server !== event.server || s.mcp || s.start > time) continue;
      if (event.tool && event.tool !== s.tool) continue;
      if (!event.tool && !["POST", "tools/call"].includes(event.method)) continue;
      if (s.end != null && time - s.end > 1000) continue;
      const diff = Math.abs(time - event.durationMs - s.start);
      if (diff < distance) {
        best = s;
        distance = diff;
      }
    }
    if (best) {
      best.mcp = event;
      if (!event.httpStatus || event.httpStatus >= 400) best.failed = true;
    }
  }
}

export function build(run, events) {
  const steps = [], roots = [], threads = [], requests = [];
  const parents = new Map(), inferred = new Map(), scopedTurns = new Set();
  const files = new Set(), calls = new Map(), agents = new Map(), active = [];
  let turn = 0, offset = 0, origin = Date.parse(events[0]?.ts ?? run.startedAt);
  let cost = 0, pending = 0, previous, result, error, usage = run.usage;
  let lastTime = 0;
  for (const event of events) {
    const { type, seq, ts, callId } = event;
    if (type === "run.started") {
      // Follow-ups reuse call IDs. Idle time between turns isn't billed runtime.
      turn++;
      origin = Date.parse(ts);
      lastTime = offset;
      calls.clear();
      agents.clear();
      active.length = 0;
      previous = error = undefined;
      pending = 0;
      continue;
    }
    const time = offset + Math.max(0, Date.parse(ts) - origin);
    if (type === "usage" || type === "run.completed") {
      if (seq >= (run.lastSeq ?? 0)) usage = event.usage;
      const delta = event.usage.costUsdNanos - cost;
      cost = event.usage.costUsdNanos;
      // These are adjacent snapshot deltas, not itemized provider charges.
      if (previous) previous.cost = (previous.cost ?? 0) + delta;
      else pending += delta;
      if (type === "run.completed") {
        offset = event.durationMs;
        for (const s of calls.values()) {
          if (s.end == null) {
            s.incomplete = true;
            s.end = offset;
          }
        }
      }
      continue;
    }
    if (type === "status") {
      if (event.state === "mcp") requests.push({ event, time, turn });
      continue;
    }
    if (type === "artifact") {
      files.add(event.path);
      continue;
    }
    let step = calls.get(callId);
    if (type === "tool.started" || type === "tool.completed" || type.startsWith("subagent.")) {
      if (!step || type === "tool.started") {
        step = { ...toolInfo(event), start: time, callId };
        calls.set(callId, step);
        if (type === "tool.completed") {
          step.start = Math.max(offset, time - (event.durationMs ?? 0));
          step.input = undefined;
          step.title = step.tool;
        }
      }
      if (type === "subagent.started") {
        step.agent = true;
        step.cost = undefined;
        if (event.description != null || event.subagentType != null) scopedTurns.add(turn);
        step.kind = "agent";
        step.family = undefined;
        step.title = firstText(event.description, step.input?.description, event.subagentType, step.tool);
        step.agentType = firstText(event.subagentType, step.input?.subagent_type);
        agents.set(callId, step);
        threads.push(step);
        active.push(step);
      }
      if (type.endsWith(".completed")) {
        // A background tool can finish launching long before its agent exits.
        if (!step.agent || type === "subagent.completed" || event.durationMs == null) {
          step.end ??= time;
          step.duration ??= event.durationMs;
        }
        if (event.ok === false) step.failed = true;
        if (type === "tool.completed") step.output = parse(event.payload);
        else {
          const index = active.indexOf(step);
          if (index >= 0) active.splice(index, 1);
          if (event.ok != null || event.durationMs != null || event.usage) scopedTurns.add(turn);
          if (event.usage) {
            step.usage = event.usage;
            step.cost = event.usage.costUsdNanos;
          }
        }
      }
    } else if (type === "thought" || type === "text") {
      step = { words: true, kind: type === "thought" ? "think" : "reply", title: event.text,
        start: lastTime, end: time };
    } else if (type === "error" || type.startsWith("budget.")) {
      const failed = type !== "budget.warning";
      const title = event.message ?? (failed ? "Budget exceeded" : "Budget warning") + " · " + money(event.costUsdNanos);
      if (failed) error = title;
      step = { kind: type === "error" ? "error" : "budget", title, failed, start: time, end: time };
    } else continue;

    lastTime = time;
    if (!step.id) {
      step.id = "s" + seq;
      step.seq = seq;
      step.turn = turn;
      step.children = [];
      if (step.words || step.tool) inferred.set(step, active.findLast(s => s !== step));
      steps.push(step);
    }
    // A wrapper and its subagent share a call ID. Either may name the parent.
    if (event.parentCallId !== undefined) {
      scopedTurns.add(turn);
      const parent = agents.get(event.parentCallId);
      parents.set(step, parent?.seq < step.seq ? parent : undefined);
    }
    if (step.agent) {
      previous = undefined;
    } else if (step.words || step.tool) {
      previous = step;
      if (pending) {
        step.cost = pending;
        pending = 0;
      }
    }
  }

  for (const step of steps) {
    // In a scoped turn an omitted parent means the main thread, even while
    // siblings overlap. Only older turns need the active time window.
    const parent = scopedTurns.has(step.turn) ? parents.get(step) : inferred.get(step);
    if (step.turn === turn && step.words && step.kind === "reply" && !parent && !parents.has(step)) result = step.title;
    if (parent) {
      step.parent = parent.id;
      parent.children.push(step);
    } else roots.push(step);
  }
  correlate(steps, requests);
  const tools = new Map();
  let count = 0;
  for (const s of steps) {
    s.running = s.end == null && run.status === "running";
    s.duration ??= Math.max(0, (s.end ?? run.durationMs) - s.start);
    if (s.agent) {
      const output = Array.isArray(s.output) ? s.output.find(part => typeof part?.text === "string")?.text : s.output;
      s.note = firstText(s.children.findLast(c => c.words && c.kind === "reply")?.title, output) || s.children.length + " steps";
    } else if (s.tool) {
      count++;
      const key = s.server ? s.title : s.tool;
      const stats = tools.get(key) ?? { count: 0, duration: 0, failed: 0 };
      stats.count++;
      stats.duration += s.duration;
      if (s.failed) stats.failed++;
      tools.set(key, stats);
    }
  }
  for (const agent of threads) agent.children = group(agent.children);
  return { steps, rows: group(roots), threads, tools, count, files: [...files], usage,
    cache: pct(usage.cachedInputTokens, usage.inputTokens), failures: steps.filter(s => s.failed),
    result: run.finalText ?? result, error: run.errorMessage ?? error };
}

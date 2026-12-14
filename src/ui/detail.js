import { api, button, copy, el, evalLink, group, link, request, search, status } from "./dom.js";
import { clock, dur, money, title } from "./format.js";
import { inspect } from "./inspector.js";
import { decodeTrace, rawRow } from "./trace.js";
import { build } from "./model.js";
import { budget } from "./runs.js";

const filters = new Map([
  ["All", () => true], ["Tools", s => s.family && !s.server], ["MCP", s => s.server],
  ["Subagents", s => s.agent || s.parent], ["Thinking", s => s.words], ["Failed", s => s.failed],
]);
const tabs = ["Timeline", "Waterfall", "Raw"];
const svg = tag => document.createElementNS("http://www.w3.org/2000/svg", tag);
// One category per step drives the tag, the row accent and the time bar.
const category = s => s.agent ? "agent" : s.words ? s.kind : s.tool || s.group ? "tool" : s.failed ? "error" : "warn";

function track(steps, total, jump) {
  const lane = svg("svg");
  lane.setAttribute("class", "track");
  lane.setAttribute("viewBox", "0 0 1000 8");
  lane.setAttribute("preserveAspectRatio", "none");
  const scale = 1000 / Math.max(total, 1);
  for (const s of steps.toSorted((a, b) => Number(!!a.failed) - Number(!!b.failed))) {
    const rect = svg("rect");
    const width = Math.min(1000, Math.max(s.failed ? 6 : 3, scale * s.duration));
    rect.setAttribute("x", Math.min(1000 - width, s.start * scale));
    rect.setAttribute("width", width);
    rect.setAttribute("height", 8);
    rect.setAttribute("class", s.failed ? "failed" : s.running ? "running" : category(s));
    const tooltip = svg("title");
    tooltip.textContent = clock(s.start) + " · " + s.title.slice(0, 100);
    rect.append(tooltip);
    if (jump) rect.onclick = () => jump(s.id);
    lane.append(rect);
  }
  return lane;
}

function axis(total, marks) {
  return group("axis", ...marks.map(fraction => clock(fraction * total)));
}

function reveal(rows, id, open) {
  for (const s of rows) {
    if (s.id === id) return true;
    if (s.children.length && reveal(s.children, id, open)) {
      open.add(s.id);
      return true;
    }
  }
  return false;
}

async function gunzip(path, signal) {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error();
  const values = await decodeTrace(await response.blob(), signal);
  return values.map((value, index) => rawRow(value, index, true));
}

export async function detail({ main, signal, id }) {
  const path = api + "runs/" + id;
  let run = await request(path, signal);
  if (signal.aborted) return;
  const params = new URLSearchParams(location.search);
  let tab = tabs.find(t => t.toLowerCase() === params.get("tab")) ?? "Timeline";
  let selected = params.get("sel"), kind = "All", provider = false, trace, loading = false;
  let traceVersion = 0;
  const events = [], frames = [], open = new Set();
  let model = build(run, events), visible = [];
  const elapsed = performance.now(), base = run.durationMs;

  const menu = el("details", "", "menu");
  const more = el("summary", "···");
  more.setAttribute("aria-label", "More actions");
  const cancel = button("Cancel run", async () => {
    cancel.disabled = true;
    try { await request(path + "/cancel", signal, "POST"); }
    catch {
      cancel.disabled = false;
      notice.textContent = "Could not cancel this run.";
    }
  }, "err");
  const copyId = button("Copy run ID", () => copy(id, copyId));
  menu.append(more, group("", link("Export trace", path + "/trace"), copyId, cancel, button("Details", () => select("run"))));
  document.addEventListener("click", e => {
    if (!more.contains(e.target)) menu.open = false;
  }, { signal });
  const crumbs = group("crumbs", link("Runs", "/ui"), " / ", run.project, " / ", el("span", id, "mono"));
  if (run.evalGroupId) crumbs.append(" / ", evalLink(run.evalGroupId));
  const state = el("span");
  const meta = el("p", "", "meta"), strip = group("strip"), result = group("result");
  const notice = el("p", "", "error");
  notice.setAttribute("role", "status");
  const view = group("view"), controls = group("tabs"), choices = group("pick");
  const query = search("Filter steps", renderRows);
  const filter = group("filter", query, choices);
  filter.hidden = true;
  const toggle = button("Filter", () => showFilter(filter.hidden), "right");
  const source = group("pick");
  const rawCount = el("span", "", "muted");
  const follow = button("Follow live", () => window.scrollTo(0, document.documentElement.scrollHeight), "follow");
  follow.hidden = true;
  main.replaceChildren(group("head", crumbs, group("titlebar", el("h1", title(run)), state, menu), meta,
    el("p", [run.model, run.harness, run.profile].join(" · "), "meta2 mono"), strip), notice,
    result, group("board", controls, filter, source, view), follow);

  const panel = el("aside", "", "inspector"), backdrop = group("backdrop");
  const close = button("×", () => select(null));
  close.setAttribute("aria-label", "Close inspector");
  const caption = el("span"), content = group("");
  panel.setAttribute("aria-label", "Inspector");
  panel.append(group("ihead", caption, close), content);
  backdrop.onclick = close.onclick;
  main.after(panel, backdrop);
  const page = main.parentElement;
  const small = matchMedia("(max-width: 1000px)");
  function modal() {
    const active = small.matches && !!selected;
    main.inert = active;
    document.querySelector("header").inert = active;
  }
  small.addEventListener("change", modal, { signal });
  signal.addEventListener("abort", () => {
    page.classList.remove("insp");
    document.querySelector("header").inert = false;
  }, { once: true });

  function select(key) {
    const prior = selected;
    selected = key;
    renderPanel();
    if (selected) {
      panel.scrollTop = 0;
      close.focus({ preventScroll: true });
    } else if (prior) {
      view.querySelector(".sel")?.focus({ preventScroll: true });
    }
    for (const node of view.querySelectorAll("[data-id]")) node.classList.toggle("sel", node.dataset.id === selected);
    sync();
  }

  function renderPanel() {
    const item = selected === "run" ? "run" : visible.find(s => s.id === selected)
      ?? model.files.map((path, i) => ({ id: "file" + i, path })).find(f => f.id === selected)
      ?? model.steps.find(s => s.id === selected);
    page.classList.toggle("insp", !!item);
    if (!item) {
      selected = null;
      content.replaceChildren();
    } else {
      caption.textContent = item.kind ?? (item.label ? "raw" : item.path ? "artifact" : "run");
      caption.className = item.kind ? "tag c-" + (item.failed ? "error" : category(item)) : "tag";
      const next = inspect(item, run, model, jump);
      if (!content.firstChild?.isEqualNode(next)) content.replaceChildren(next);
    }
    modal();
  }

  function sync() {
    params.set("tab", tab.toLowerCase());
    if (selected && !selected.startsWith("p")) params.set("sel", selected);
    else params.delete("sel");
    history.replaceState(null, "", location.pathname + "?" + params);
  }

  function jump(key) {
    if (tab === "Raw") tab = "Timeline";
    provider = false;
    reveal(model.rows, key, open);
    showFilter(false);
    toolbar();
    select(key);
    view.querySelector(".sel")?.scrollIntoView({ block: "center" });
  }

  function header() {
    if (!state.firstChild?.classList.contains("s-" + run.status)) state.replaceChildren(status(run.status));
    cancel.hidden = run.status !== "running";
    const { failures, count, threads, cache, files, error } = model;
    meta.replaceChildren(el("b", dur(run.durationMs)), " · ", budget(run, true),
      " · " + cache + " cached · " + count + (count === 1 ? " tool call" : " tool calls"));
    if (threads.length) meta.append(" · " + threads.length + (threads.length === 1 ? " subagent" : " subagents"));
    if (failures.length) meta.append(" · ", button(failures.length + (failures.length === 1 ? " failed step" : " failed steps"),
      () => jump(failures[0].id), "err"));
    meta.append(" · ", button("Details", () => select("run")));
    const lane = track(model.steps.filter(s => !s.agent), run.durationMs, jump);
    strip.replaceChildren(lane);
    if (threads.length) strip.append(track(threads, run.durationMs, jump));
    strip.append(axis(run.durationMs, [0, 1]));
    const text = error || (run.status === "completed" ? model.result : "");
    result.replaceChildren();
    result.className = error ? "result bad" : "result";
    if (text) result.append(el("p", error ? "Stopped" : "Result", error ? "label err" : "label"),
      el("p", text, error ? "answer err" : "answer"));
    if (files.length) result.append(group("files mono", ...files.map((path, i) => {
      const file = button(path.split("/").pop() || path, () => select("file" + i));
      file.title = path;
      return file;
    })));
  }

  function showFilter(show) {
    filter.hidden = !show;
    toggle.textContent = show ? "Hide filter" : "Filter";
    toggle.setAttribute("aria-expanded", show);
    if (show) query.focus();
    else {
      query.value = "";
      kind = "All";
      renderRows();
    }
  }

  async function loadTrace() {
    const version = ++traceVersion;
    loading = true;
    trace = undefined;
    renderRows();
    const rows = await gunzip(path + "/trace", signal).catch(() => null);
    if (signal.aborted || version !== traceVersion) return;
    trace = rows;
    loading = false;
    renderRows();
  }

  function toolbar() {
    controls.replaceChildren(...tabs.map(name => {
      const node = button(name, () => {
        tab = name;
        provider = false;
        select(null);
        showFilter(false);
        toolbar();
      });
      if (name === tab) node.setAttribute("aria-current", "page");
      return node;
    }), toggle);
    choices.hidden = tab === "Raw";
    query.placeholder = tab === "Raw" ? "Search frames" : "Filter steps";
    query.setAttribute("aria-label", query.placeholder);
    choices.replaceChildren(...[...filters.keys()].map(name => {
      const node = button(name, () => {
        kind = name;
        toolbar();
        renderRows();
      });
      node.setAttribute("aria-pressed", name === kind);
      return node;
    }));
    source.hidden = tab !== "Raw";
    source.replaceChildren(...["Stream events", "Provider trace (raw.ndjson.gz)"].map((name, i) => {
      const node = button(name, () => {
        provider = !!i;
        select(null);
        toolbar();
        if (provider && (!trace || run.status === "running") && !loading) loadTrace();
        else renderRows();
      });
      node.setAttribute("aria-pressed", !!i === provider);
      return node;
    }), rawCount);
  }

  function stepRow(s, depth, flat) {
    const expanded = open.has(s.id);
    const branch = !flat && (s.group || (s.agent && s.children.length));
    const waterfall = tab === "Waterfall";
    const row = button("", () => {
      if (branch || (s.words && !waterfall)) {
        if (expanded) open.delete(s.id);
        else open.add(s.id);
        renderRows();
      } else select(selected === s.id ? null : s.id);
    }, waterfall ? "wrow" : "row");
    row.dataset.id = s.id;
    if (!s.group) visible.push(s);
    if (selected === s.id) row.classList.add("sel");
    if (s.running) row.classList.add("run");
    if (s.failed && !s.group) row.classList.add("fail");
    row.classList.add("c-" + category(s));
    if (s.group) row.classList.add("grp");
    else if (s.tool && !s.agent) row.classList.add("cmd");
    const name = el("span", "", "ttl");
    if (branch || (s.words && !waterfall)) {
      row.setAttribute("aria-expanded", expanded);
      if (branch) name.append(el("i", "", expanded ? "caret o" : "caret"));
      else if (expanded) row.classList.add("x");
    }
    name.append(s.title);
    if (s.group && s.failed) name.append(el("span", " · " + s.failed + " failed", "err"));
    const type = el("span", s.kind, "k tag");
    const time = el("span", s.duration || (s.agent && s.end != null) ? dur(s.duration) : "", "d");
    if (s.words) time.title = "Estimated from the preceding event";
    const label = el("span", "", waterfall ? "wl" : "main");
    if (waterfall) {
      label.append("↳ ".repeat(depth), type, name);
      row.append(label, track(s.group ? s.children : [s], run.durationMs), time);
    } else {
      const note = s.mcp ? "HTTP " + s.mcp.httpStatus + " · " + dur(s.mcp.durationMs) : s.note ?? "";
      const sub = el("span", "", s.group ? "sub mono" : "sub");
      const agentType = s.agentType !== s.title ? s.agentType : undefined;
      sub.append([agentType, note].filter(Boolean).join(" · "));
      label.append(name, sub);
      const cost = el("span", s.cost || s.usage ? money(s.cost) : "", "c");
      if (s.usage) cost.title = "Observed subagent usage. Background counts may be partial.";
      else if (s.cost) cost.title = "Change in cumulative usage";
      row.append(el("span", clock(s.start), "t"), type, label, time, cost);
    }
    return row;
  }

  function renderRows() {
    const q = query.value.toLowerCase();
    const focused = document.activeElement?.dataset.id;
    visible = [];
    const list = group(tab === "Timeline" ? "list" : "wf");
    if (tab === "Raw") {
      const rows = provider ? trace ?? [] : frames;
      visible = rows.filter(f => !q || f.text.toLowerCase().includes(q));
      rawCount.textContent = visible.length + " frames";
      for (const f of visible) {
        const row = button("", () => select(selected === f.id ? null : f.id), "rrow");
        row.dataset.id = f.id;
        row.classList.toggle("sel", selected === f.id);
        const ts = typeof f.frame?.ts === "string" ? f.frame.ts.slice(11, 19) : "";
        row.append(...[f.number, ts, f.label, f.preview].map(v => el("span", v)));
        list.append(row);
      }
      if (provider && !trace) list.append(el("p", loading ? "Decompressing…" : "Could not read the trace. Try Export trace.", "empty"));
    } else {
      const flat = q || kind !== "All";
      const rows = flat ? model.steps.filter(s => filters.get(kind)(s) && (!q ||
        JSON.stringify([s.kind, s.title, s.agentType, s.note, s.input, s.output, s.mcp]).toLowerCase().includes(q))) : model.rows;
      if (tab === "Waterfall" && rows.length) list.append(group("wrow waxis", "", axis(run.durationMs, [0, .25, .5, .75, 1]), ""));
      function append(parent, rows, depth) {
        for (const s of rows) {
          parent.append(stepRow(s, depth, flat));
          if (!flat && open.has(s.id) && s.children.length) {
            const kids = tab === "Timeline" ? group("kids") : parent;
            if (kids !== parent) parent.append(kids);
            append(kids, s.children, depth + 1);
          }
        }
      }
      append(list, rows, 0);
      if (tab === "Waterfall" && rows.length) list.append(group("legend", ...[["tool", "Tool"], ["think", "Thinking (estimated)"],
        ["reply", "Reply"], ["agent", "Subagent"], ["failed", "Failed"]].map(([cls, text]) => el("span", text, cls))));
    }
    if (!list.childElementCount) list.append(el("p", q || kind !== "All" ? "Nothing matches." :
      run.status === "running" ? "Waiting for events…" : "No events.", "empty"));
    // Keep unchanged rows mounted while live events arrive or the clock ticks.
    const current = view.firstChild;
    if (current?.className === list.className) {
      const next = Array.from(list.children);
      for (const [i, child] of next.entries()) {
        const old = current.children[i];
        if (!old) current.append(child);
        else if (!old.isEqualNode(child)) old.replaceWith(child);
      }
      while (current.children.length > next.length) current.lastChild.remove();
    } else view.replaceChildren(list);
    if (focused && !view.contains(document.activeElement)) view.querySelector('[data-id="' + focused + '"]')?.focus({ preventScroll: true });
  }

  document.addEventListener("keydown", e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") {
      if (menu.open) menu.open = false;
      else if (selected) select(null);
      else showFilter(false);
      return;
    }
    if (e.target === query) return;
    if (e.key === "/" && !main.inert) {
      e.preventDefault();
      showFilter(true);
    }
    if (!selected || !["j", "k", "ArrowDown", "ArrowUp"].includes(e.key)) return;
    const index = visible.findIndex(s => s.id === selected);
    const next = visible[index + (["j", "ArrowDown"].includes(e.key) ? 1 : -1)];
    if (index >= 0 && next) {
      e.preventDefault();
      select(next.id);
      view.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
    }
  }, { signal });

  toolbar();
  let frame, timer, caughtUp = !run.lastSeq;
  const atBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 60;
  function refresh() {
    frame = undefined;
    const live = run.status === "running";
    const followEnd = live && atBottom() && caughtUp && !selected && filter.hidden;
    if (live) run.durationMs = base + performance.now() - elapsed;
    model = build(run, events);
    header();
    renderRows();
    if (caughtUp && selected && !(provider && loading)) renderPanel();
    if (followEnd) window.scrollTo(0, document.documentElement.scrollHeight);
    follow.hidden = !live || atBottom() || !!selected;
  }
  function schedule() {
    frame ??= requestAnimationFrame(refresh);
  }
  window.addEventListener("scroll", () => {
    follow.hidden = run.status !== "running" || atBottom() || !!selected;
  }, { signal });
  refresh();
  if (run.status !== "running" && !run.lastSeq) return;
  const stream = new EventSource(path + "/events");
  if (run.status === "running") timer = setInterval(schedule, 1000);
  function stop() {
    stream.close();
    clearInterval(timer);
  }
  signal.addEventListener("abort", () => {
    stop();
    cancelAnimationFrame(frame);
  }, { once: true });
  stream.onerror = () => {
    notice.textContent = stream.readyState === EventSource.CLOSED ? "Event stream unavailable." : "Reconnecting…";
    if (stream.readyState === EventSource.CLOSED) stop();
  };
  stream.onopen = () => { notice.textContent = ""; };
  stream.onmessage = async ({ data }) => {
    const event = JSON.parse(data);
    if (signal.aborted || event.seq <= (events.at(-1)?.seq ?? 0)) return;
    events.push(event);
    frames.push(rawRow(event, 0, false));
    if (event.seq >= run.lastSeq) {
      if (!caughtUp && selected) reveal(build(run, events).rows, selected, open);
      caughtUp = true;
      if (event.seq > run.lastSeq) {
        if (event.type === "usage" || event.type === "run.completed") {
          run.usage = event.usage;
          run.costUsd = (run.usage.costUsdNanos / 1e9).toFixed(9);
        }
        if (event.type === "run.completed") {
          stop();
          traceVersion++;
          trace = undefined;
          loading = false;
          if (provider) loadTrace();
          run.status = event.outcome === "budget.exceeded" ? "budget_exceeded" : event.outcome === "timeout" ? "failed" : event.outcome;
          run.durationMs = event.durationMs;
          schedule();
          try { run = await request(path, signal); } catch { return; }
          if (signal.aborted) return;
        }
      } else if (run.status !== "running") stop();
    }
    schedule();
  };
}

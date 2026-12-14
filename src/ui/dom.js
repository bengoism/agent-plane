export function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

export function group(cls, ...children) {
  const box = el("div", undefined, cls);
  box.append(...children.map(v => typeof v === "string" ? el("span", v) : v));
  return box;
}

export function link(text, path) {
  const a = el("a", text);
  a.href = path;
  return a;
}

export function button(label, action, cls) {
  const node = el("button", label, cls);
  node.type = "button";
  node.onclick = action;
  return node;
}

export function status(s) {
  const node = el("span", undefined, "status s-" + s);
  node.append(el("i", "", "dot"), s.charAt(0).toUpperCase() + s.slice(1).replaceAll("_", " "));
  return node;
}

export function search(label, update) {
  const input = el("input", "", "search");
  input.type = "search";
  input.placeholder = label;
  input.setAttribute("aria-label", label);
  input.oninput = () => update(input.value);
  return input;
}

export const heading = (title, ...extra) => group("heading", el("h1", title), ...extra);
export const metric = (label, value) => group("metric", el("small", label), el("strong", value));
export const evalLink = name => link(name, "/ui/evals/" + encodeURIComponent(name));
export const api = "/v1/admin/";

export async function request(path, signal, method = "GET", data) {
  const result = await fetch(path, { method, signal, body: JSON.stringify(data),
    headers: { "content-type": "application/json", "x-inspector": "1" } });
  const reply = await result.json();
  if (!result.ok) throw new Error(reply.error ?? "Request failed");
  return reply;
}

export async function copy(value, target) {
  try {
    await navigator.clipboard.writeText(value);
    target.textContent = "Copied";
  } catch { target.textContent = "Select and copy manually"; }
}

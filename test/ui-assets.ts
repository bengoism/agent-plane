import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

export async function checkAssets(get: (path: string, authorization?: string) => Promise<Response>, admin: string) {
  const ui = new URL("../src/ui/", import.meta.url);
  const authorization = "Basic " + Buffer.from("admin:" + admin).toString("base64");
  const files = (await readdir(ui)).filter(file => file.endsWith(".js") || file === "style.css");
  for (const path of ["/ui", "/ui/projects", "/ui/runs/demo", "/ui/evals/pair", ...files.map(f => "/ui/" + f)]) {
    const challenge = await get(path);
    assert.equal(challenge.status, 401, path);
    assert.match(challenge.headers.get("www-authenticate")!, /^Basic /);
    const response = await get(path, authorization);
    assert.equal(response.status, 200, path);
    const policy = response.headers.get("content-security-policy")!;
    for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'"]) {
      assert.ok(policy.split("; ").includes(directive), policy);
    }
    const mime = path.endsWith(".js") ? "application/javascript" : path.endsWith(".css") ? "text/css" : "text/html";
    assert.equal(response.headers.get("content-type"), mime + "; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const content = await response.text();
    const file = mime === "text/html" ? "index.html" : path.slice(4);
    assert.equal(content, await readFile(new URL(file, ui), "utf8"));
    assert.doesNotMatch(content, /innerHTML|document\.write|eval\(|\.style\b|<style|style=|<script>/);
  }
  for (const path of ["/ui/missing.js", "/ui/%2e%2e%2fserver%2ffetch.ts", "/ui/sub/app.js", "/ui/__proto__"]) {
    assert.equal((await get(path, authorization)).status, 404);
  }
}

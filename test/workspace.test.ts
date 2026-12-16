import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { turnDirectories } from "../src/runner/workspace.ts";

test("only shell turns inherit configured office tool settings", async t => {
  const settings = { EMF_PLUS_DISABLE: "1", YUNET_MODEL_PATH: "/opt/models/example.onnx" };
  for (const key of Object.keys(settings)) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    delete process.env[key];
  }

  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const unset = yield* turnDirectories(true);
    Object.assign(process.env, settings);
    const shell = yield* turnDirectories(true);
    const restricted = yield* turnDirectories(false);
    for (const [key, value] of Object.entries(settings)) {
      assert.equal(shell.env[key], value);
      assert(!Object.hasOwn(restricted.env, key));
      assert(!Object.hasOwn(unset.env, key));
    }
  })));
});

test("each turn owns a private temporary directory and removes its contents", async () => {
  const paths = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const paths = [];
    for (const allowShell of [true, false]) {
      const { home, cwd, env } = yield* turnDirectories(allowShell);
      const tmp = env.TMPDIR;
      assert(tmp && tmp !== home && tmp !== cwd);
      assert.equal(tmp, env.TEMP);
      assert.equal(tmp, env.TMP);
      writeFileSync(join(tmp, "test"), "temporary");
      paths.push(tmp);
    }
    return paths;
  })));
  assert.notEqual(paths[0], paths[1]);
  for (const path of paths) assert(!existsSync(path));
});

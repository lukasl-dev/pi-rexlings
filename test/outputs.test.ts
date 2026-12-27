import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { snapshot } from "../src/outputs.ts";

test("rejected snapshots leave no partial batch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rex-outputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "data");
  const folder = join(root, "tree");
  await mkdir(folder);
  await writeFile(file, "ok");
  await symlink(file, join(folder, "link"));

  for (const path of [file, folder, root]) {
    await assert.rejects(snapshot(root, randomUUID(), [file, path]));
    assert.deepEqual(await readdir(join(root, "outputs")), []);
  }
});

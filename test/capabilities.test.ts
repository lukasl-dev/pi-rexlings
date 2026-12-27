import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capabilities } from "../src/capabilities.ts";
import { encodeFrame } from "../src/launch.ts";
import { Rex } from "../src/rex.ts";

test("PATH presence does not verify a backend", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names = ["bwrap", "systemd-run", "muvm", "git", "nix"];
  for (const name of names) symlinkSync(process.execPath, join(dir, name));
  mkdirSync(join(dir, "pi"));
  writeFileSync(join(dir, "rex"), "", { mode: 0o600 });

  const report = await capabilities({ PATH: dir, TOKEN: "not-for-report" });
  assert.deepEqual(report.installed, names);
  for (const backend of ["bubblewrap", "systemd", "microvm"] as const)
    assert.deepEqual(report.backends[backend], {
      installed: true,
      verified: false,
    });
  assert.equal(report.cpu.available, availableParallelism());
  assert.equal(report.memoryMiB.total, Math.floor(totalmem() / 2 ** 20));
  assert.equal(report.userManagerSocket, false);
  assert.doesNotMatch(JSON.stringify(report), /not-for-report|probe-/);
});

test("remote discovery runs Node in the target session", async () => {
  const rex = new Rex({});
  rex.readCommand = async (session, argv, timeout) => {
    assert.equal(session, "destination");
    assert.deepEqual(argv.slice(0, 2), ["node", "-e"]);
    assert.ok(timeout > 0 && timeout <= 10000);
    assert.doesNotMatch(argv.join(" "), /local-only/);
    const frame = execFileSync(process.execPath, argv.slice(1), {
      encoding: "utf8",
      env: { PATH: "", TOKEN: "destination-only" },
      timeout,
    });
    return "banner\n" + frame.trim();
  };

  const report = await capabilities(
    { PATH: "/local-only", TOKEN: "local-only" },
    { rex, session: "destination" },
  );
  assert.equal(report.nodeVersion, process.version);
  assert.deepEqual(report.installed, []);
  assert.equal(report.backends.bubblewrap.installed, false);
  assert.doesNotMatch(JSON.stringify(report), /destination-only/);
});

test("rejects malformed, oversized and unexpected remote reports", async () => {
  const rex = new Rex({});
  const report = await capabilities({});
  for (const screen of [
    "node not found",
    "x".repeat(8193),
    encodeFrame(report).trim().slice(0, -1),
    encodeFrame(report), // backend claims must not come from the terminal
  ]) {
    rex.readCommand = async () => screen;
    await assert.rejects(capabilities({}, { rex, session: "target" }));
  }
});

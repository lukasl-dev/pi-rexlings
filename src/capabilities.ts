import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { decodeFrame } from "./launch.ts";
import type { Rex } from "./rex.ts";

const commands = [
  "bwrap",
  "systemd-run",
  "systemctl",
  "muvm",
  "env",
  "git",
  "nix",
  "nix-shell",
  "node",
  "bun",
  "pi",
  "rex",
] as const;

const strict = { additionalProperties: false };
const label = Type.String({ maxLength: 160, pattern: "^[^\x00-\x1f]*$" });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const facts = Type.Object(
  {
    platform: label,
    arch: label,
    nodeVersion: label,
    cpu: Type.Object(
      { model: label, logical: count, available: count },
      strict,
    ),
    memoryMiB: Type.Object({ total: count, free: count }, strict),
    gpuPciIds: Type.Array(
      Type.String({ pattern: "^[a-f0-9]{4}:[a-f0-9]{4}$" }),
      {
        maxItems: 16,
      },
    ),
    installed: Type.Array(Type.Enum(commands), {
      uniqueItems: true,
      maxItems: commands.length,
    }),
    maxUserNamespaces: Type.Union([count, Type.Null()]),
    userManagerSocket: Type.Boolean(),
    kvmReadWrite: Type.Boolean(),
  },
  strict,
);

type Facts = Static<typeof facts>;

export async function capabilities(
  env: NodeJS.ProcessEnv,
  remote?: { rex: Rex; session: string },
) {
  const report = remote ? await readRemote(remote) : probe(env, commands);
  const has = (name: Facts["installed"][number]) =>
    report.installed.includes(name);

  // Verification would require starting a scope, sandbox or VM.
  return {
    ...report,
    backends: {
      native: { installed: true, verified: true },
      bubblewrap: { installed: has("bwrap"), verified: false },
      systemd: { installed: has("systemd-run"), verified: false },
      microvm: { installed: has("muvm"), verified: false },
    },
  };
}

async function readRemote({ rex, session }: { rex: Rex; session: string }) {
  // The destination may have Node but no Rexlings runtime yet.
  const script = String.raw`
    const tools = ${JSON.stringify(commands)};
    const data = (${probe.toString()})(process.env, tools);
    const bytes = Buffer.from(JSON.stringify(data));
    const { createHash } = require("node:crypto");
    console.log("rexlings " + createHash("sha256").update(bytes).digest("hex"));
    console.log(bytes.toString("base64").match(/.{1,64}/g).join("\n"));
    console.log(".");
  `;
  const screen = await rex.readCommand(session, ["node", "-e", script], 5000);
  if (screen.length > 8192) throw new Error("Oversized capability report");
  const value = decodeFrame(
    screen.slice(screen.lastIndexOf("\nrexlings ") + 1),
  );
  if (!Value.Check(facts, value)) throw new Error("Invalid capability report");
  return value;
}

// Sent verbatim to Node. Keep dependencies inside the function.
function probe(env: NodeJS.ProcessEnv, tools: typeof commands): Facts {
  const fs = process.getBuiltinModule("node:fs");
  const os = process.getBuiltinModule("node:os");
  const path = process.getBuiltinModule("node:path");
  const { X_OK, R_OK, W_OK } = fs.constants;
  const directories = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  function accessible(file: string, mode: number) {
    try {
      fs.accessSync(file, mode);
      return fs.statSync(file);
    } catch {
      return undefined;
    }
  }
  const installed = tools.filter((name) =>
    directories.some((dir) => accessible(path.join(dir, name), X_OK)?.isFile()),
  );

  function read(file: string) {
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }

  const gpuPciIds: string[] = [];
  const drm = "/sys/class/drm";
  try {
    for (const card of fs.readdirSync(drm)) {
      if (!/^card\d+$/.test(card)) continue;
      const device = path.join(drm, card, "device");
      const vendor = read(path.join(device, "vendor"));
      const id = read(path.join(device, "device"));
      if (/^0x[0-9a-f]{4}$/.test(vendor) && /^0x[0-9a-f]{4}$/.test(id))
        gpuPciIds.push(vendor.slice(2) + ":" + id.slice(2));
      if (gpuPciIds.length === 16) break;
    }
  } catch {
    // DRM may be absent or hidden in a container.
  }

  const max = read("/proc/sys/user/max_user_namespaces");
  const runtime = env.XDG_RUNTIME_DIR;
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cpu: {
      model: cpus[0]?.model.slice(0, 160) ?? "",
      logical: cpus.length,
      available: os.availableParallelism(),
    },
    memoryMiB: {
      total: Math.floor(os.totalmem() / 2 ** 20),
      free: Math.floor(os.freemem() / 2 ** 20),
    },
    gpuPciIds,
    installed,
    maxUserNamespaces: /^\d+$/.test(max) ? Number(max) : null,
    userManagerSocket:
      !!runtime &&
      !!accessible(path.join(runtime, "systemd/private"), W_OK)?.isSocket(),
    kvmReadWrite: !!accessible("/dev/kvm", R_OK | W_OK)?.isCharacterDevice(),
  };
}

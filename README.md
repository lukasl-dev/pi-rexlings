# pi-rexlings

Run [Pi](https://github.com/earendil-works/pi) subagents in background
[Rex](https://www.superlogical.com/rex/docs) tabs. Children report to the
parent and close by default. Persistent children stay open for more work.

## Setup

Requires `pi` 1.4+ on Node 22.18+ with `node:sqlite` and `rex` on `PATH`
with `rex api`, `rex events` and `rex block inspect`.
Tested on Linux: Pi 1.4.0 and 1.5.2 with Rex
0.1.0-preview.22; Pi 1.6.1 with Rex 0.1.0-preview.25.

```sh
pi install git:github.com/lukasl-dev/pi-rexlings
```

Start Pi in a Rex tab, or `/reload` if it’s already running there.

With [pi.nix](https://github.com/lukasl-dev/pi.nix), add
`github:lukasl-dev/pi-rexlings` as an input and use this extension path:

```nix
let packages = inputs.pi-rexlings.packages.${pkgs.stdenv.hostPlatform.system};
in "${packages.default}/src/extension.ts"
```

## Use

> Use `rex_subagent` to summarise `README.md` in one sentence. Don’t edit files.

By default the child uses the parent’s Rex session, working directory, model
and thinking level. To use a different session, find it with
`rex_sessions_list` or create one with `rex_session_create`, then pass its ID
or exact, unique name as `session`. Results arrive automatically; don’t poll.

`/rexlings list` shows runs; `/rexlings doctor` checks the setup.
`/rexlings interrupt <name-or-id>` sends Escape. `/rexlings cancel <name-or-id>`
closes only the child’s block. `/reload` resumes supervision.

## Execution backends

Set `execution` on each `rex_subagent` call. The selected backend wraps the
whole Pi process, including its tools, for the lifetime of the agent.
Omitting it is equivalent to `{"backend":"native"}`. No host profiles are
required. Install the selected backend on the destination Linux machine.
Rexlings does not retry failed launches natively.

For example, to run tests with a CPU and memory budget:

```json
{
  "task": "Run the test suite and summarise failures.",
  "execution": {
    "backend": "systemd",
    "cpuPercent": 200,
    "memoryMiB": 4096,
    "swapMiB": 0,
    "tasks": 256
  }
}
```

- **systemd** creates a transient user scope with `systemd-run`. All limits
  are optional integers. 100% is one CPU of aggregate time, not affinity.
  `tasks` counts threads too. Zero swap disables swapping for the scope.
  Requires a user manager and the corresponding cgroup v2 controllers.
  External services such as the Nix daemon are outside the budget.
- **Bubblewrap**: `{"backend":"bubblewrap","writable":true}`. Requires
  `bwrap` and user namespaces. The host filesystem is mounted read-only
  except for the Pi profile, resumed session and, with `writable: true`,
  the working directory. A read-only workspace cannot overlap writable
  state. The host network is shared by default. `network: false` also
  cuts off network access for the model provider.
- **microVM**: `{"backend":"microvm","cpus":2,"memoryMiB":4096}`.
  Requires KVM, `muvm` (tested with 0.6.0), GNU `env` and Node 22.18+.
  Each launch boots a fresh guest with the first requested CPUs from the
  allowed set (default one) and 2048 MiB RAM by default (minimum 512).
  These size the guest, not the host-side VM overhead. Use profile-based
  credentials: arbitrary host environment variables are not forwarded.
  Guest loopback and Unix sockets are distinct from the host’s.

**Use trusted agents.** A systemd scope controls resources, not access.
Bubblewrap leaves host files readable and host sockets visible. The VM has
its own kernel but shares **writable host files** through virtiofs. All
backends have access to the Pi profile and its credentials.

## Persistent agents

Set `persistent: true` on `rex_subagent` to keep the child open after it
reports. Omit `task` to start idle. For example:

```json
{
  "persistent": true,
  "piSession": { "mode": "clone", "source": "current" },
  "sendTo": ["parent"],
  "sharedRecord": true,
  "task": "Review the changes. Publish your findings as review.md."
}
```

Resume the same **Pi session** in the same profile to supervise the same
children, even from a different Rex block. A new session or clone does not
inherit ownership. Keep the child’s Rex session and server alive. Closing
its block ends the process; resuming the parent does not restart it.
While the parent is away, children can finish work. Routing, record updates
and report collection resume when the parent returns.

### Messages

Use `rex_subagents_list` to get an agent ID or terminal name. The task label
is not an address. The parent can message any live child:

```json
{ "to": "moss-fox", "message": "Review the new tests.", "mode": "followUp" }
```

`rex_message` queues a Pi custom message. `followUp` (default) waits for
current work, `steer` intervenes between model calls and `nextTurn` waits
without waking the recipient. Queued does not mean read. An ephemeral
child can exit before it reads a message.

Children have no outgoing grants by default. `sendTo` allows `parent` or
specific peers. The parent replaces grants with `rex_permissions`, e.g.
`{"agent":"moss-fox","sendTo":["lake-swan"]}`. This does not grant the
reverse direction. A child calls `rex_message` with `{}` to list targets.
Task reports and `caller_ping` blocker reports are automatic, independent
of these grants. Grants control Rexlings, not shell or filesystem access.

### Pi history

`session` selects a Rex destination. `piSession` selects local Pi history:

- `new` (default) starts empty.
- `resume` continues an absolute `source` file in place. Close its previous
  writer first. Rexlings locks coordinate only within one Pi profile.
- `clone` copies the active branch through `entryId` (default: latest
  complete point, excluding an unfinished tool call).
- `fork` copies the branch **before** the user message at `entryId`.

Clone and fork accept `source: "current"` or an absolute Pi session path.
Use `sessionFile` from the agent list for a local child. Remote launches
start fresh; the parent does not transfer conversation history.

### Shared record and artefacts

`rex_record` with `{"append":"..."}` appends an attributed note of up to
2,048 characters. `{}` reads the latest 32 entries. The parent keeps the
append-only record. Children with `sharedRecord: true` receive snapshots
asynchronously and can append. All participants can read each other’s
notes, independently of messaging permissions.

A child can call `rex_publish` zero or more times before reporting:
`{"paths":["review.md","screenshots"]}`. Each call snapshots up to 64
files or directories with distinct names. Links and special files are
rejected. The report lists the resulting `outputs/<batch>` directories
on the parent. Remote mail and artefacts require `rex cp` and a server
with filesystem support.

## Other machines

Register the host with `rex hosts add` on the parent machine. Pass the exact
`host` from `rex_hosts_list`, a destination `session`, and an absolute `cwd`.
No separate host config or relay.

The destination needs `pi` on Rex’s `PATH` or an absolute `piCommand`.
Runtime order: Node 22.18+, Bun, then `nix-shell -p nodejs` if neither is
installed. The first launch copies the launcher into the destination Pi
profile’s `rexlings/runtime/`. Keep the destination session and server running
until the report arrives.

## Configuration

The Pi profile (`$PI_CODING_AGENT_DIR`, default `~/.pi/agent`) can contain
`rexlings/config.json` with `piCommand` (command and arguments),
`terminal.naming` (`random` or `task`), `terminal.prefix`, and `terminal.mute`.

```json
{
  "piCommand": ["pi"],
  "terminal": { "naming": "task", "prefix": "review", "mute": true }
}
```

`mute` defaults to `false`. It asks connected Rex apps to mute each child tab,
including its error and blocker notifications. The client must support
`client.tab.mute` and allow remote control. Rune enables this per host and
shows an in-app notice when a tab is muted. If muting fails, the child still
runs and reports normally.

Run files stay under `rexlings/runs/` on the parent and `rexlings/incoming/`
on the remote host.

## Development

```sh
npm ci
npm run check
npm run test:integration
```

Integration tests use disposable local Rex servers and Pi profiles.
Set `PI_REXLINGS_TEST_BACKENDS=1` to exercise all three Linux backends.

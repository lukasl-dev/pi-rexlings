# pi-rexlings

Run [Pi](https://github.com/earendil-works/pi) subagents in background
[Rex](https://www.superlogical.com/rex/docs) tabs.

- **Lifecycle:** Ephemeral children report back and close; persistent children
  stay open across tasks and parent reloads.
- **Isolation:** Optional Linux execution backends (`systemd`, Bubblewrap,
  microVM), per-agent workspaces, Nix flake environments, and budgets.
- **Coordination:** Priority task queues, structured results, directional
  messaging, groups, event subscriptions, shared notes, checkpoints, and
  published artefacts.
- **Remote hosts:** Launch on any machine registered with `rex hosts add`—no
  separate daemon or host config.

## Setup

Requires `pi` 1.4+ on Node 22.18+ (`node:sqlite`) and `rex` on `PATH` with
`rex api`, `rex events`, and `rex block inspect`. Tested on Linux with Pi
1.4.0–1.6.1 and Rex 0.1.0-preview.22–25.

```sh
pi install git:github.com/lukasl-dev/pi-rexlings
```

Start Pi in a Rex tab, or run `/reload` if it is already running there.

With [pi.nix](https://github.com/lukasl-dev/pi.nix), add
`github:lukasl-dev/pi-rexlings` as an input and point to the extension:

```nix
let packages = inputs.pi-rexlings.packages.${pkgs.stdenv.hostPlatform.system};
in "${packages.default}/src/extension.ts"
```

## Usage

> Use `rex_subagent` to summarise `README.md` in one sentence. Don’t edit files.

By default a child inherits the parent’s Rex session, working directory, model,
and thinking level. To target another session, list sessions with
`rex_sessions_list` or create one with `rex_session_create` and pass its ID or
exact unique name as `session`. Results arrive automatically; do not poll.

Manage children with `/rexlings`:

| Command                            | Effect                                                       |
| ---------------------------------- | ------------------------------------------------------------ |
| `/rexlings list`                   | Show runs, states, and problems                              |
| `/rexlings doctor`                 | Check Rex connection, session, and config                    |
| `/rexlings interrupt <name-or-id>` | Send Escape to the child without closing Pi                  |
| `/rexlings cancel <name-or-id>`    | Close only the child’s Rex block (never sibling splits)      |
| `/rexlings resume <name-or-id>`    | Start an idle replacement from a lost local agent’s history  |
| `/rexlings forget <name-or-id>`    | Stop supervising and hide the run; leaves terminal and files |

`/reload` resumes supervision of live children.

### After a Rex restart

Rexlings verifies each live run against its destination’s host and instance
identity and never adopts a replacement tab or another host:

- **Lost** (same host, new Rex instance): the run retires quietly, leaves the
  widget without a failure notification or another cancellation attempt, and
  stays visible in `/rexlings list`.
- **Disconnected** (destination unreachable, or host identity changed): affected
  runs collapse into a single `disconnected` count in the widget while Rexlings
  retries and shows each problem in `/rexlings list`.

Recover or clear runs with `/rexlings resume` / `rex_subagent_resume` and
`/rexlings forget` / `rex_subagent_forget` (both take `target` as a name or run
ID). Resuming clones a lost local agent’s saved Pi history and reuses its
working directory without replaying queued tasks, messaging grants, or shared
record access. **Forgetting a live child does not stop it**—use `cancel` to
close its block.

## Execution and environments

Pass `execution`, `workspace`, `resources`, `environment`, and `budget` to
`rex_subagent`. For example, to keep Pi online while running tests in an
offline sandbox with resource and cost limits:

```json
{
  "task": "Run the tests and explain any failures.",
  "workspace": { "mode": "snapshot" },
  "execution": {
    "backend": "bubblewrap",
    "scope": "workload",
    "writable": true,
    "network": false
  },
  "resources": { "cpu": 2, "memoryMiB": 4096, "swapMiB": 0, "tasks": 256 },
  "budget": { "durationSeconds": 1800, "turns": 100, "costUsd": 10 }
}
```

Use `rex_capabilities` with `{}` locally or `{ "host": "...", "session": "..." }`
remotely to inspect available CPUs, memory, GPUs, and installed backends before
launching. Failed backend launches are never retried natively.

### Backends

Omitting `execution` runs `{"backend": "native"}`. Install the selected backend
on the destination Linux machine:

- **`systemd`** (`cpuPercent`, `memoryMiB`, `swapMiB`, `tasks`): wraps Pi in a
  transient `systemd-run` user scope (`100` = one core of aggregate CPU time;
  `swapMiB: 0` disables swap; external daemons like `nix-daemon` are outside
  the scope).
- **`bubblewrap`** (`scope`, `writable`, `network`): requires `bwrap` and user
  namespaces. Default `scope: "agent"` mounts the host read-only except the Pi
  profile, session, and (when `writable: true`) `cwd`; `network: false` also
  blocks model API calls. With `scope: "workload"`, Pi stays on the host while
  shell and file tools run in fresh sandboxes; extensions themselves are not
  sandboxed.
- **`microvm`** (`cpus`, `memoryMiB`): boots a fresh KVM guest via `muvm`
  (tested with 0.6.0, default 1 CPU / 2048 MiB RAM, min 512 MiB). Guest
  loopback and Unix sockets are isolated; host environment variables are not
  forwarded, so use profile-based credentials.

**Use trusted agents, extensions, and flakes.** `systemd` limits resources, not
access; Bubblewrap leaves host files readable and sockets visible; microVMs
share writable host files via virtiofs; all backends can read the Pi profile
and its credentials.

### Workspaces, flakes, and budgets

- **Workspaces (`workspace.mode`):** `shared` (default) uses `cwd`; `readonly`
  and `overlay` require Bubblewrap (publish overlay files before closing);
  `empty` starts in a fresh directory; `snapshot` copies Git-visible files
  including dirty/untracked changes without `.git` or common credential names;
  `worktree` creates a detached Git checkout at `workspace.base` (default
  `HEAD`, clean up with `git worktree remove`). Inspect diffs with
  `rex_changes` (patches over 128 KiB are truncated).
- **Outer scopes and Nix flakes:** `resources` creates an outer systemd user
  scope (`cpu` in cores, combinable with native, Bubblewrap, or microVM).
  `environment: { "flake": ".#research", "locked": true }` enters `nix develop`
  inside the backend without modifying `flake.lock`.
- **Accounting and limits:** `rex_usage` reports active time, tokens, estimated
  cost, turns, tool calls, errors, Pi CPU time, and peak RSS. `budget` caps
  `durationSeconds`, `idleSeconds`, `turns`, `toolCalls`, and `costUsd` across
  assignments (event-driven/sampled limits, not hard billing caps).

## Persistent agents and coordination

Set `persistent: true` on `rex_subagent` to keep a child open between tasks
(omit `task` to start idle):

```json
{
  "persistent": true,
  "piSession": { "mode": "clone", "source": "current" },
  "sendTo": ["parent"],
  "sharedRecord": true,
  "task": "Review the changes. Publish your findings as review.md."
}
```

Ownership follows the parent’s **Pi session** within the same profile (even
from a different Rex block). A new session or clone does not inherit ownership.
Keep the child’s Rex session and server running; while the parent is away,
children keep working and report collection resumes when the parent returns.

- **Task queues & structured results:** Queue separate tasks with `rex_assign`
  (up to 128 queued per agent, higher integer `priority` first, non-preemptive)
  and inspect answers with `rex_task`. Pass `result.schema` (up to 16 KiB) to
  require validated JSON submissions via `rex_submit` (up to 64 KiB, returned
  in `result.data`). Restrict capabilities at launch with `policy` (`tools`
  allowlist, `publish`, `record`).
- **Messages, groups & subscriptions:** Address live children by run ID or
  terminal name with `rex_message` (`followUp`, `steer`, or `nextTurn`).
  Outgoing child grants are explicit and directional (`sendTo` /
  `rex_permissions`); reports and `caller_ping` work regardless. Group agents
  with `rex_group` to broadcast via `to: "@group"`, and wire acyclic event
  triggers (`completed`, `failed`, `help`, `artifact_published`) with
  `rex_subscribe`.
- **Shared record & artefacts:** `rex_record` maintains an append-only shared
  note log (up to 2,048 chars per note, latest 32 read) for the parent and
  children with `sharedRecord: true`. Children snapshot up to 64 files or
  directories per batch via `rex_publish`, delivered to `outputs/<batch>` on
  the parent.
- **Pi history & checkpoints:** `piSession` selects local history (`new`,
  `resume`, `clone`, or `fork` from `"current"` or a session path).
  `rex_checkpoint` saves a local idle or completed agent (optionally with a
  workspace snapshot or `suspend: true`; overlays cannot be checkpointed).
  `rex_restore` branches a new persistent agent locally, or transfers a
  history-only checkpoint to a remote `destination` (`host`, `session`, `cwd`)
  without copying workspace files or credentials.

## Remote hosts

Register a destination with `rex hosts add` on the parent, then pass its exact
`host` (from `rex_hosts_list`), a destination `session`, and an absolute `cwd`.

The remote host needs `pi` on Rex’s `PATH` (or an absolute `piCommand`) and
Node 22.18+, Bun, or `nix-shell -p nodejs` (checked in that order). The first
launch caches the launcher in the destination profile’s `rexlings/runtime/`.
Remote mail and artefacts require `rex cp` and a server with filesystem
support.

## Configuration

Optional config lives at `$PI_CODING_AGENT_DIR/rexlings/config.json` (default
`~/.pi/agent/rexlings/config.json`):

```json
{
  "piCommand": ["pi"],
  "terminal": { "naming": "task", "prefix": "review", "mute": true }
}
```

`terminal.naming` is `"random"` (default) or `"task"`. `terminal.mute` defaults
to `false` and asks connected Rex clients supporting `client.tab.mute` to mute
new child tabs; failure to mute never blocks a run. Run state is stored under
`rexlings/runs/` on the parent and `rexlings/incoming/` on remote hosts.

## Development

```sh
npm ci
npm run check
npm run test:integration
```

Integration tests run against disposable local Rex servers and Pi profiles. Set
`PI_REXLINGS_TEST_BACKENDS=1` to include all three Linux execution backends.

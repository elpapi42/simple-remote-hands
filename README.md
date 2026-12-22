# Simple Remote Hands

A pool of remote machines for AI agents, through one MCP server.

A **hub** keeps the list of machines and routes each tool call to the machine it names. A small **daemon on each machine** dials out to the hub and runs the call with four native coding tools: `read`, `write`, `edit` and `bash`. The machines need no AI agent, no SSH server, no VPN and no open port.

```text
agent ──MCP (local)──▶ hub ◀──ZeroMQ, encrypted── daemon on each machine
```

The tools are [Pi](https://pi.dev)'s own coding tools, run on the machine itself, so a remote call behaves as the same call made by a local agent there. The project adds no restriction of its own: no command filter, no path limits, no time limit. The hub selects nothing and schedules nothing; the agent reads the list of machines and decides where to work.

**Status: early. It works and is tested on Linux. macOS is supported and passes the automated tests, including the real services, but has not been used on a person's Mac yet.**

## Install

Node.js 22.19 or newer, on the hub and on every machine.

```bash
npm install -g simple-remote-hands
```

The command is `srh`. The install is about 230 MB, most of it libraries that the coding tools' package brings and this program does not use.

## Set up a pool

On the hub, which is the machine your agent runs on:

```bash
srh hub start --address hub.example.com:24745   # the address machines will dial
srh hub invite laptop                           # prints: srh machine join srh1....
```

On the machine you want in the pool, paste the printed command:

```bash
srh machine join srh1.... --dir ~/code
srh machine describe "The frontend workspace is at ~/code/shop. Docker is installed."
```

Back on the hub:

```bash
srh hub machines
```

```text
laptop: online, load 0.42
  16 processors, 62 GB, linux x64, ana@laptop, default directory /home/ana/code
  The frontend workspace is at ~/code/shop. Docker is installed.
```

Then point your agent at the hub's MCP server, `http://127.0.0.1:24746/mcp`. It is Streamable HTTP, on this machine only, with no credentials.

The hub needs one TCP port that machines can reach (24745 by default), or a tunnel in front of it (next section). Both roles install themselves as a service of the current user, with systemd on Linux and launchd on macOS, and start again after a restart.

## Without an open port: a tunnel in front of the hub

The hub always listens on TCP. Machines can also reach it through a proxy that carries a TCP connection as a WebSocket, such as a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) route with a `tcp://` service. The hub then needs no open port and no fixed address, and the machines need nothing installed besides this package.

```bash
srh hub start --listen 127.0.0.1:24745 --address wss://hub.example.com/srh
```

In the tunnel, route that hostname and path to `tcp://localhost:24745`. Join codes then carry the `wss://` address. The address is chosen per invitation (`srh hub invite <name> --address ...`), so one hub can have machines on its own network by `host:port` and others through the tunnel.

On the machine, the daemon opens a local port, copies each connection to the WebSocket and back without reading it, and connects to that port. The encryption and the key check stay between the machine and the hub: the proxy carries bytes it cannot read. A proxy hides the hub from port scans; it does not decide who may connect, the hub's keys do.

## The tools

| Tool | Arguments | What a program receives |
| --- | --- | --- |
| `machines` | none | `{ machines: [{ name, online, lastSeen, description, defaultDir, platform, arch, hostname, user, cpus, memoryBytes, load, runningCalls }] }` |
| `bash` | `machine`, `command`, `timeout?`, `cwd?` | `{ output, truncated, fullOutputPath?, exitCode }` |
| `read` | `machine`, `path`, `offset?`, `limit?`, `cwd?` | `{ text }` or `{ image }` |
| `write` | `machine`, `path`, `content`, `cwd?` | `{ message }` |
| `edit` | `machine`, `path`, `edits`, `cwd?` | `{ message, diff }` |

- `machine` is required on every call. `cwd` is absolute, relative to the machine's default directory, or starts with `~`.
- A call that fails returns `{ error, code }`, for example `machine_offline`, `unknown_machine` or `connection_lost`. It does not throw.
- `bash` is the whole shell: pipes, `cmd &`, `nohup`, long commands. Output is limited as Pi limits it (the last 2,000 lines or 50 KB); the full output stays in a file on that machine, readable with `read`.
- `read` gives the model Pi's page (2,000 lines or 50 KB) and gives a program the whole file, up to 1 MB. Above that a program gets an error and never a part of the file, so a script cannot take a page for the whole file and write it back.
- While a command runs, the hub sends progress messages with its newest output, at least every 15 seconds. A client that restarts its time limit on progress can therefore wait for a command of any length.

## When the network gets in the way

- **The machine is offline:** the call fails at once and says when the machine was last seen.
- **The connection drops during a call:** the command keeps running. If the machine is back within the grace period (60 seconds; `srh hub start --grace <seconds>`), the call continues and returns normally. After that the call fails with `connection_lost`, and the machine kills the command when it notices, so a failed call never keeps working unseen.
- **The call is cancelled,** or its caller hangs up: the command's process tree is killed.
- Processes a command leaves running belong to the machine's service and end when the service stops.

## Security

Read this before you add a machine you care about.

- **Whoever can call the MCP server can run any command on every machine of the pool,** as the user who installed the daemon there. The server listens on loopback only and refuses requests from web pages. Every local program on the hub can reach it.
- **The daemon runs as the user who ran `srh machine join`,** with everything that user can reach. Use a dedicated user if that is too much.
- **Hub and machines** talk over ZeroMQ with CURVE: encrypted, with a fresh key per connection. A machine only talks to a hub that holds the hub's secret key. The hub accepts a connection only from a key in its registry, checked before any message reaches the application, and then identifies the machine by a token.
- **A join code works once** and expires in 15 minutes. The machine replaces the code's key and token with its own on first contact, so the hub never holds a machine's secret key. Whoever gets an unused code can register as that machine, so send it privately.
- **`srh hub revoke <name>`** removes a machine: its key and token stop working.
- **The hub's port is open to whoever can reach it,** directly or through a tunnel. The library behind it (libzmq) has had serious bugs in this position, the last ones published in 2020. Keep the package current.
- **Each machine keeps a log** of what ran on it (`srh machine log`): time, tool, directory, command and exit code, never file contents.
- Secrets are in `~/.srh/hub/hub-key.json` and `~/.srh/machine/machine.json`, readable only by their owner.

## On each machine

- **Environment:** a service does not get your shell's environment. The daemon asks your login shell for it once at start, so commands find the programs you installed. Restart the service after you change it: `srh machine start`.
- **Sleep:** while a call runs, the daemon keeps the machine from sleeping for being idle. Closing the lid still sleeps it.
- **Limits (Linux):** every command is a child of the service, so `systemctl --user edit srh-machine.service` with `CPUWeight=` or `MemoryMax=` caps all of them.
- **macOS:** the service runs while you are logged in. macOS keeps background programs out of Desktop, Documents, Downloads, iCloud Drive and external disks unless Node has Full Disk Access; keep workspaces elsewhere in your home folder. `bash` uses Homebrew's `bash` when it is installed, since macOS ships version 3.2. Run `srh machine join` in a terminal on the Mac itself, not over SSH.

## Commands

```text
srh hub start [--address <host:port | wss://host/path>] [--listen <host:port>] [--mcp 127.0.0.1:<port>] [--grace <seconds>]
srh hub invite <name> [--address <host:port | wss://host/path>]
srh hub machines [--json]
srh hub revoke <name>
srh hub status | stop | run

srh machine join <code> [--dir <path>] [--description <text>] [--shell <path>] [--no-service]
srh machine describe <text>
srh machine dir <path>
srh machine status
srh machine log [-n <count>] [--json]
srh machine start | stop | run
srh machine leave [--no-service]
```

State is in `~/.srh`, or in `$SRH_HOME`.

## What it does not do

It does not choose machines, schedule work, coordinate agents, move tasks or copy files between machines. It has no interactive terminal and no port forwarding. Those belong to the agents that use it, or to other tools.

## Development

```bash
git clone https://github.com/elpapi42/simple-remote-hands.git
cd simple-remote-hands
npm install
npm test                        # builds, then runs the tests
node scripts/service-check.mjs  # installs both roles as real services, calls every tool, removes them
```

`src/hub` is the hub (registry, routing, the MCP server), `src/machine` the daemon (the executor around Pi's tools, the connection), `src/service` the systemd and launchd installers, and `src/protocol.ts` the messages between hub and machines.

A release is a tag: `npm run release:version -- patch` (or `minor`, `major`, a version), commit, push, then `git tag v<version> && git push origin v<version>`. The tag runs `.github/workflows/release.yml`, which publishes the GitHub release and the package to npm with trusted publishing.

## License

MIT

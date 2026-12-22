# Claude Code

A Frontier Runtime that runs [Claude Code](https://code.claude.com) as an agent
on your workers. It is one of Frontier's Initial Applications, written against
Frontier's Application Interface (`interfaces/application.d.ts`) like any other
Application.

Its id is `github.com/frontierengineer/application-claude-code`, the repository it
is published from.

Claude Code needs a Claude subscription, such as Pro or Max, or an Anthropic API
key. You sign in once on each worker, from Frontier's Models view, which runs
Claude Code's own login there in a terminal you type into. The Runtime never
holds or opens your sign-in.

## What it does

On every worker, the worker bundle:

- **Probes** whether Claude Code is installed and signed in there, and which
  models it offers. A key or a cloud provider set in the worker's environment
  counts as signed in. Otherwise it asks Claude Code, with `claude auth status
  --json`, and reads only whether it is signed in, how, on which plan and until
  when. The answer is kept until the login changes or expires, Frontier asks for
  a new one, or ten minutes pass. `.credentials.json` is never opened; only the
  time it last changed is read. A `claude` on the PATH is asked when it is at
  least `cliMinimum` in `src/signin.ts`, else the one the adapter carries. The
  same one runs the two ways to sign in, `claude auth login --claudeai` and
  `claude auth login --console`. A locked macOS
  keychain, as on a Mac no one has logged in to since it restarted, is said as
  locked, with the command that unlocks it.
- **Installs** the Claude Code ACP adapter,
  `@agentclientprotocol/claude-agent-acp`, at the version this Application pins,
  into its own directory on the worker with npm: the npm beside the Node that
  runs the worker, which a Frontier build carries, else the PATH's. An adapter
  already on the PATH is used instead when it is at least the minimum version
  (`adapterMinimum` in `src/runtime.ts`) and of the same major version; the log
  says which adapter runs, and why one on the PATH was passed over. npm is
  held to its progress, not to the clock: it runs for as long as it finishes
  requests, grows a download or writes into the install, and is killed once it
  has done none of them for 2 minutes; a failed or stalled install is said
  with its reason, and
  Frontier tries it again at longer and longer waits, or when the person does. A registry the worker
  cannot reach is named as unreachable, and a firewall's certificate npm does
  not trust is said as such.
- **Lists models** by asking the Claude Agent SDK which models it supports, in
  the background, and keeps them for 12 hours. Each model is grouped by family,
  with the effort levels it supports as a setting. Each names its provider,
  Anthropic or the cloud Claude Code is set to use, as its quotas do, so
  Frontier's Models view counts what its turns used to that provider.
- **Launches** one agent per session with `spawnAgent`, speaking version 1 of
  the Agent Client Protocol. The chosen model is set with `ANTHROPIC_MODEL`.
- **Tells its quotas** when the Models view asks, which the worker does at most
  once every five minutes. Signed in to a Claude subscription, it asks Claude
  Code itself, through the SDK it installed, as Claude Code's own `/usage`
  does: the plan, the share used of each window (the 5-hour session, the week,
  and the week of each model the plan scopes) with when each resets, and the
  extra usage turned on. Claude Code reads its own sign-in; no token passes
  through this Application, and it skips its scan of the worker's transcripts.
  A cloud provider or an API key is billed per token, said without asking for
  quotas; signed out there is no account; an expired login says to sign in
  again.
- **Ties Frontier's permission modes** to Claude Code's own modes, as data in
  `contributions.json` (`permissionModes`), and Frontier sets the mode:
  - *Ask for approval* puts Claude Code in `default`, the mode it calls
    Manual, which asks before every edit and command.
  - *Auto* puts it in `auto`, where Claude's own classifier allows what it
    judges safe and asks about the rest. The adapter offers `auto` with every
    model unless Claude Code's settings turn Auto off; asked for it with a
    model that has no Auto, it runs in `acceptEdits` instead and reports that
    mode.
  - *Allow everything* puts it in no mode. Claude Code starts in the mode its
    own settings name as `permissions.defaultMode`, else in `auto` where its
    model has it, else in `default`, and Frontier allows whatever it asks.

Claude Code takes an agent definition through options the Worker does not send,
so a small launcher sits between the Worker and the adapter. It passes every
message through untouched, except that it adds the session's options to
`_meta.claudeCode.options` of `session/new`, `session/load` and `session/resume`:

- An agent definition with instructions becomes Claude Code's main agent
  (`agent` and `agents`), with its description, tools, disallowed tools and model.
- A definition with only tool limits sets `tools` and `disallowedTools`.
- A model version's effort setting becomes `effort`.
- The session's Skills become `plugins`: one local plugin, named `frontier`, in
  this Application's own directory on the worker, holding a copy of each
  Skill's folder under `skills/<name>/`. Claude Code knows each as
  `frontier:<name>`. The same Skills with the same files are the same plugin,
  and other Skills or files make another, so the plugin a running session was
  handed never changes. A Skill whose name holds anything but letters, digits,
  `_` and `-`, whose name an earlier Skill has, or whose folder holds no
  `SKILL.md` is left out, and the log says why. A session with no Skills gets
  no plugin.

The launcher is a process `spawnAgent` started, so a session survives a reload
of this Application as the interface promises. While it runs it holds its
session's Skills plugin with a file named by its process id; a launch removes
every plugin that no running launcher holds and no launch handed in the last
10 minutes.

Every process the Runtime runs has a deadline, so a probe always answers: the
macOS keychain check it makes is given 5 seconds, asking for the sign-in 15, and the model listing in the
background 90.

The surface bundle's **configuration view** shows Claude Code's state on every
worker and its models. It is plain HTML and `frontier-*`
elements, drawn by Frontier's Design System in the person's own appearance.

## Layout

| Path | What |
| --- | --- |
| `contributions.json` | The Application as data: its runtime, the Claude Code mode each permission mode puts it in, and its configuration view. |
| `worker.ts`, `src/runtime.ts` | The runtime: probe, install, launch and quotas. |
| `src/signin.ts` | Asking Claude Code whether it is signed in, and the ways to sign in. |
| `src/models.ts` | Turning Claude Code's models into the interface's models. |
| `src/quotas.ts` | Turning what Claude Code tells of its plan's limits into the interface's quotas. |
| `src/definition.ts` | Reading an agent definition's front matter. |
| `src/skills.ts` | The plugin that hands a session's Skills to Claude Code, and removing those no session holds. |
| `src/scripts.ts` | The launcher, and the model listing and quotas scripts, written to the worker. |
| `src/installer.ts`, `src/machine.ts`, `src/version.ts` | Finding npm, running installs once at a time and naming a registry that cannot be reached, running processes with a deadline, and judging a version found on the PATH. |
| `surface.ts`, `src/status-view.ts` | The configuration view. |
| `translations.json` | Every message a person reads, by token. |
| `test/` | Unit tests, with a fake npm, a fake adapter speaking ACP and a fake SDK, and a browser test of the configuration view. |

## Developing

The Application is checked the way it ships, against a Frontier checkout:

```sh
npm test            # or: node scripts/check.mjs
```

It type-checks every bundle against the checkout's Application Interface
(`interfaces/application.d.ts`), runs the tests with Node's test runner, and
bundles each entry file the way the Host does. It finds the checkout at
`../../frontier` (a `frontier` beside the directory holding this repository), or
at `FRONTIER_REPO`, and borrows TypeScript, esbuild, Playwright and Node's types from it,
so that checkout's dependencies must be installed. It needs Node.js 22.6 or
later. No test reaches the network, calls a model or installs anything: npm, the adapter and the Claude Agent SDK are fakes under `test/fixtures/`.

The browser test draws the configuration view inside the Design System the
checkout provides, in the dark and the light scheme; with `VIEW_SHOTS=<directory>`
it keeps a screenshot of each.

To try it in Frontier itself, put this repository in the `applications`
directory beside a Frontier checkout, as `claude-code`; a Source Build of that
checkout carries every Application there as an Initial Application, so a new
installation starts with it. From the checkout, `bash modcon/scripts/tool.sh ui
--remake --applications <that directory>` makes the Electron app with them and
photographs it.

## License

MIT, as `LICENSE` states.

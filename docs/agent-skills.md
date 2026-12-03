# Agent skills

If you build with an AI coding agent (Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, Windsurf, OpenCode and
others), give it the MuxLedger skill. It teaches the agent the rules that keep money right, the common tasks, and how to
review MuxLedger code, and carries the guides and the reference as files it opens when it needs them.

The skill is a folder in this repository, [`skills/muxledger`](../skills/muxledger/SKILL.md), in the open
[Agent Skills](https://agentskills.io) format. It holds no keys and runs nothing: it is text the agent reads.

## Install it

**Claude Code**, as a plugin, in a session:

```text
/plugin marketplace add https://bitbucket.org/crackedstudios/muxledger.git
/plugin install muxledger@muxledger
```

From a shell: `claude plugin marketplace add https://bitbucket.org/crackedstudios/muxledger.git`, then
`claude plugin install muxledger@muxledger --scope user`. Recent versions do both in one step:
`/plugin install muxledger --marketplace https://bitbucket.org/crackedstudios/muxledger.git`.

**Any agent**, with the [`skills`](https://github.com/vercel-labs/skills) command line:

```sh
REPO=https://bitbucket.org/crackedstudios/muxledger.git
npx skills add $REPO --skill muxledger              # in this project, for the agents it finds
npx skills add $REPO --skill muxledger -g -a codex  # in all projects, for Codex
```

**By hand**: copy the folder `skills/muxledger` into the agent's skills folder.

| Agent          | In a project        | For all projects              |
| -------------- | ------------------- | ----------------------------- |
| Claude Code    | `.claude/skills/`   | `~/.claude/skills/`           |
| Codex          | `.agents/skills/`   | `~/.agents/skills/`           |
| Cursor         | `.agents/skills/`   | `~/.cursor/skills/`           |
| GitHub Copilot | `.agents/skills/`   | `~/.copilot/skills/`          |
| Gemini CLI     | `.agents/skills/`   | `~/.gemini/skills/`           |
| Windsurf       | `.windsurf/skills/` | `~/.codeium/windsurf/skills/` |
| OpenCode       | `.agents/skills/`   | `~/.config/opencode/skills/`  |

These are the folders as of December 2026; your agent's documentation has the last word.

**Claude in the browser or the desktop app**: zip the folder (`cd skills && zip -r muxledger.zip muxledger`) and add it
under **Settings → Capabilities → Skills**.

## Use it

Ask for what you want: "give each new user a MuxLedger account at sign-up", "write the webhook handler", "review this
payment route". The agent loads the skill when the task matches its description. In Claude Code you can also call it directly
with `/muxledger:muxledger`.

The agent still needs what you would need: an API's URL and a key, in environment variables. Point it at Testnet.

## What it teaches

- **Nine rules** that it follows in what it writes, and checks in what it reviews: integer amounts, idempotency keys
  from your own data, links sent only to their customer, a payment done only when `payment.confirmed` says so, webhooks
  verified on the raw body, no balances of your own, which errors mean "nothing happened" and which mean "unknown",
  where the keys live.
- **The common tasks**: an account at sign-up, showing where to pay in, balance and history, asking for a payment, a
  backup device, who pays the network fees, the webhook handler.
- **A review checklist** for MuxLedger code.
- **Pooled accounts**, retired: what to know about code that still uses them.
- **References**: [accounts customers hold](self-custody.md), every guide, the [SDK](sdk.md), the
  [REST API](api.md), [security](security.md), and the pages of [pooled accounts](pooled.md), copied from these
  docs.

## Keeping it current

The references are generated from these docs, and the docs do not build while they differ. After changing a page:

```sh
pnpm --filter @muxledger/docs skill
```

To update an installed copy: in Claude Code, `claude plugin marketplace update muxledger`; with `npx skills`, run the
same `add` again.

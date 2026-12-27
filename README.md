# Starplex AI plugins

Plugins that bring Starplex AI into agent apps.

| Plugin | For | Contents |
| --- | --- | --- |
| [`starplex-grok-bot`](starplex-grok-bot) | Grok Bot | `starplex-setup`, plus one stub per Starplex skill (`starplex`, `starplex-documentation`, `starplex-harnesses`, `starplex-incident`, `starplex-rca`) that points at the copy the connector keeps current |
| [`starplex-session`](starplex-session) | Claude Code | A mod that names the session after its Starplex item and shows that item above the prompt |

## The Claude Code session mod

`starplex-session` reads the item a session works on from Starplex. It names
the session after the item and shows the item above the prompt. `/item <ref>`
focuses an item and `/item off` clears it. It does this in sessions a person
sees, not in `claude -p` runs.

It needs an MCP server connection named `starplex`; a connection under another
name is not used. `starplex setup-mcp` makes that connection, as
[Connect a repository](https://docs.starplex.dev/connect) describes.

### Install

The install command needs Claude Code 2.1.292 or later, and the mod is tested
on 2.1.354. Run this in the repository where you want the mod:

```sh
claude plugin install starplex-session --marketplace starplex-ai/plugins --scope project
```

Keep `--scope project`. Without it the mod is installed for you in every
repository, including ones that do not use Starplex.

Claude Code clones over SSH when your GitHub SSH key works, and over HTTPS when
it does not. If an install or update still fails on SSH, make it use HTTPS only:

```sh
export CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1
```

### Set it up for a team

Commit this to the repository's `.claude/settings.json`, adding to what the
file already holds:

```json
{
  "extraKnownMarketplaces": {
    "starplex": {
      "source": { "source": "github", "repo": "starplex-ai/plugins" },
      "autoUpdate": true
    }
  },
  "enabledPlugins": {
    "starplex-session@starplex": true
  }
}
```

The file names the marketplace and the plugin and turns on automatic updates.
It does not install anything by itself: after trusting the folder, each person
runs the install command above once in their clone.

### Update

Claude Code leaves automatic updates off for this marketplace unless a setting
turns them on, as the `autoUpdate` line above does. You can also turn them on
under `/plugin`, on the Marketplaces tab. To update by hand, run these in the
repository and then restart Claude Code:

```sh
claude plugin marketplace update starplex
claude plugin update starplex-session@starplex --scope project
```

### Working on the mod itself

A repository that keeps its own copy of the mod under `.claude/skills/` runs
that copy, unless the published mod is installed and enabled there, for you in
every repository or by that repository's settings. If it is, start Claude Code
with your working copy:

```sh
claude --plugin-dir .claude/skills/starplex-session
```

## Layout

Claude Code reads `.claude-plugin/marketplace.json` and Cursor reads
`.cursor-plugin/marketplace.json`. Each lists the plugin folders for its app.

Licensed under the [MIT licence](LICENSE).

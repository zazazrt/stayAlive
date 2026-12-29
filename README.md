# stayAlive

stayAlive is a plugin for [OpenCode](https://opencode.ai).

> Status: early-stage scaffold. Plugin source code is not yet included in this repository.

## About OpenCode plugins

OpenCode plugins extend OpenCode's behavior and add new features. A plugin is a single package that can contribute one or more parts:

| Part | Entry | Role |
| --- | --- | --- |
| Server | `.` or `./server` | Runs in the OpenCode server; adds tools, hooks, integrations, commands, and agents |
| TUI | `./tui` | Runs in the terminal UI |
| GUI | `./gui-experimental` | Loaded by OpenCode Desktop (`plugin.toml` + JS/TS source) |
| RPC | `./rpc` | Typed RPC contracts between parts |

All parts share the `@opencode/plugin` SDK.

## Installation

Once published, add the plugin to your `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "stayAlive"
  ]
}
```

Or manage it with the CLI:

```sh
opencode plugin add stayAlive
opencode plugin list
opencode plugin update stayAlive
opencode plugin remove stayAlive
```

## Local development

Load a local plugin directory by pointing `plugins` at its path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "./plugins/stayAlive"
  ]
}
```

Files under `.opencode/plugins/` are also discovered automatically during development.

## Documentation

- Plugin configuration and loading: <https://opencode.ai/docs/plugins>
- Building plugins: <https://opencode.ai/docs/build/plugins>
- Server plugin API: <https://opencode.ai/docs/build/plugins/server>

## Repository layout

```
.
├── README.md
├── LICENSE
└── .gitignore
```

## License

MIT

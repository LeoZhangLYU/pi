# Pi

Pi is an extensible AI agent that works from your terminal. Give it a goal and a working folder, and it can inspect files, run commands, edit content, and work through multi-step tasks.

Use Pi for software development, research notes, writing projects, data files, or hobby work. You can use Pi as is, prompt it to adapt itself to your workflow, or build other applications powered by Pi using the SDK.

## Start using Pi

New to Pi? Follow the [Quickstart](get-started/quickstart.md) to install Pi, connect a model, and complete your first task.

If Pi is already installed, choose what you want to do:

- [Use Pi interactively](guides/run/usage.md) to add files, run commands, direct ongoing work, and export results.
- [Choose a model](guides/run/models.md) or connect a subscription, API key, local model, or compatible endpoint.
- [Continue or branch a session](guides/run/sessions.md) to resume work or explore another approach without losing history.
- [Configure Pi](guides/customize/configuration.md) for your preferences, working folders, instructions, and reusable resources.
- [Understand how Pi works](get-started/how-pi-works.md), including tools, context, sessions, and the agent loop.

## Customize Pi

Pi can reuse prompts, load specialized instructions, add executable integrations, change its terminal interface, connect model services, and distribute these resources as packages.
Use the [Quickstart customization chooser](get-started/quickstart.md#choose-how-to-customize-pi) to select the smallest mechanism that meets your need.

- [Configure Pi](guides/customize/configuration.md) for preferences, instructions, and resource loading.
- [Create prompt templates](guides/customize/prompt-templates.md) for reusable prompts that expand from the editor.
- [Add skills](guides/customize/skills.md) to give Pi specialized instructions it loads on demand.
- [Create themes](guides/customize/themes.md) to change the colors Pi uses in interactive mode and HTML exports.
- [Use Pi packages](guides/customize/packages.md) to install and share extensions, skills, prompts, and themes together.
- [Connect MCP servers](guides/customize/mcp.md) to expose external tools and resources.
- [Build extensions](guides/build/extensions.md) for custom tools, commands, and lifecycle hooks.

## Automate or embed Pi

- Use [print mode](reference/cli.md#invocation-and-output) for one-off and scripted tasks.
- Use [JSON event stream mode](reference/json.md) to consume structured events from one run.
- Use [RPC mode](reference/rpc.md) to control a separate Pi process.
- Use the [TypeScript SDK](guides/build/sdk.md) to run Pi inside an application.

## Find reference and setup information

Use the reference pages to look up [CLI options](reference/cli.md), [settings](reference/settings.md), [providers](reference/providers.md), [keybindings](reference/keybindings.md), and [environment variables](reference/environment-variables.md).

### Reference

Look up [slash commands](reference/slash-commands.md), [codemode](reference/codemode.md), the [session file format](reference/session-format.md), [compaction and branch summaries](reference/compaction.md), and [message types](reference/message-types.md). For process integration, see [RPC commands](reference/rpc-commands.md) and [RPC extension UI](reference/rpc-extension-ui.md).

### Building on Pi

[Add custom providers](guides/build/custom-provider.md), [route with virtual models](guides/build/virtual-models.md), [build terminal UI components](guides/build/tui.md), and [integrate with the CLI](guides/build/cli-integration.md).

### Setup

For platform-specific help, see [Terminal Setup](guides/run/terminal-setup.md), [Windows](guides/run/windows.md), [tmux](guides/run/tmux.md), [Termux on Android](guides/run/termux.md), or [Containerization](guides/run/containerization.md).

To run models locally, see [Local Models with llama.cpp](guides/run/llama-cpp.md) or the [NVIDIA RTX walkthrough](guides/run/nvidia-rtx-llama-cpp.md). [Configure shell commands](guides/run/shell-aliases.md) covers aliases and shortcuts for launching Pi.

## Work safely

Pi's tools and extensions run with the permissions of the Pi process. Project trust controls which project resources Pi loads, but it does not sandbox tool calls. Review [Security](guides/run/security.md) before using untrusted files, repositories, extensions, or unattended automation.

# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

This checkout uses **DeepSeek Harness 0.3.0-rc.4** with Node.js `^24.22.3 || >=26.13.1`. The launchers use the local CLI installed by `pnpm install --frozen-lockfile`. Existing installations can [upgrade in place](docs/local-issues.md#upgrading-an-existing-checkout) without recreating a profile.

## Local issues on Windows and Linux

To run without GitHub, use a dedicated DSH profile. Set `localRepository` for a single checkout or `multiProject: true` for a shared panel with **Default**, a project switcher and a global worker limit. On Windows, run `./scripts/dsh-superagent.ps1 start -MultiProject` in PowerShell 7. The launcher uses a private copy of the pinned pnpm version to install dependencies, build all three plugins and register them with Harness. It resumes interrupted setup and reuses existing settings. See the [Windows quick start](docs/local-issues.md#windows-quick-start). The **Issues** tab supports drafts, comments, explicit dispatch, history and review of local commits. The default deployment still uses GitHub.

In multi-project mode, [register GitHub accounts and choose the issue source per project](docs/local-issues.md#mixing-local-and-github-issues). Local and GitHub projects share the worker limit. Existing projects stay local until you change their source.

Open a local issue, GitHub Issue, [GitLab Issue](docs/local-issues.md#gitlab) or [Jira Issue](docs/local-issues.md#jira-cloud-and-data-center) in a multi-project profile and choose **Dispatch task → Workflow** to [configure roles, generate a task graph and approve execution](docs/local-issues.md#smart-workflows). Direct assignment remains available. The **Workflows** tab also lets you [edit workflow steps, simulate and publish a template](docs/workflow-templates.md). You can also [ask the main agent to design, publish and submit a plan for approval](docs/workflow-templates.md#managing-workflows-from-the-main-agent).

See [Windows and local issue setup](docs/local-issues.md) for the PowerShell launcher, Linux configuration and verification steps. For optional [trusted LAN access](docs/local-issues.md#trusted-lan-access), add `-Lan` on Windows or `--lan` on Linux.

## Independent Skill Manager

[Skill Manager](packages/dsh-skill-manager/README.md) adds a separate Harness sidebar entry for discovering, copying and versioning Codex, Claude Code, Antigravity and other local skills. It runs with or without SuperAgent. On Windows, `start` and `init` check all three plugins and repair missing links or registrations.

[MCP Manager](packages/dsh-mcp-manager/README.md) adds per-tool permissions for native Harness MCP servers and isolated connections for imported services. Choose **MCP 管理 → 扫描导入** on the host, review the configuration, test the connection and grant specific tools. Access starts disabled.

## Project skills and collections

Open **Superagent → Workflows → Project defaults** to customize the nine stages. Use **Skill Manager → Collections** to group managed skills globally or per project. Bind collections to roles and modules in the workflow editor. See the [project skills guide](docs/project-skills.md) for examples.

## GitHub setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)

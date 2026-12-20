# dsh-skill-manager

An independent DeepSeek Harness 0.3.0-rc.4 plugin with a Web sidebar, a native skill provider and an optional workspace service. No SuperAgent dependency is required. Build from the checkout root with `pnpm install --frozen-lockfile` and `pnpm build`. The output directory includes the bundled YAML and validation libraries.

## Install

On Windows, `start` and `init` check both SuperAgent and Skill Manager and repair missing links and bundle registrations. To repair Skill Manager alone, stop the server and run the first command from the checkout root with the same profile and DSH home as before. The second command starts the server.

```powershell
pwsh -File ./scripts/dsh-superagent.ps1 install-skills -MultiProject
pwsh -File ./scripts/dsh-superagent.ps1 start -MultiProject
```

Omit `-MultiProject` for a single repository. Use `-ProfileName` for a named profile.

To add or remove the plugin independently on Linux or Windows, use the CLI for an existing Harness web profile. Set `DSH_HOME` to its home first. Run from the checkout root, replacing `my-web` with your profile name.

```sh
pnpm exec dsh plugin --profile my-web add "link:$PWD/packages/dsh-skill-manager"
# To uninstall this plugin later
pnpm exec dsh plugin --profile my-web remove dsh-skill-manager
```

Restart Harness after changing packages. Removing this plugin leaves its data on disk. The native filesystem providers can then expose source skills again. Without the plugin, SuperAgent can use built-in stage skills and project guidance. Managed skills and collections require the plugin to be loaded.

## Use

Open **Skill Manager** from the Harness sidebar. Pick **Global**, an individual workspace or **Global and all projects**. Workspaces come from the Harness workspace registry and from SuperAgent's optional project registration. The server scans only known roots. It accepts neither a directory nor a file path from the browser.

1. Click **Scan skills**. Discovery reads local files, including uncommitted project skills. It never runs scripts. Search by name or description. Inspect skipped entries and name conflicts before importing.
2. Import a complete copy. Project discoveries default to private copies. **Copy to global library** makes a copy available to other projects in this DSH home. Bulk import applies to filtered new skills in their source scopes and commits each copy separately. A failure stops the batch without reverting successful imports.
3. Enable the skill after reviewing its files. Adoption masks the native same-name skill even while disabled. In a project, a private skill wins over a global one. Global items support a project override and a pinned revision. Resetting overrides restores inheritance. Project changes affect the next skill lookup, not instructions already injected into a conversation.
4. Scan again to detect file changes, including binary assets. Importing an update selects the new revision for followers. The version menu can switch back. The comparison shows files added, changed and removed relative to the preceding revision, plus the instructions. Different sources with conflicting names require renaming the incoming skill.
5. **Delete** moves the managed entry to trash, clears overrides and retains immutable copies for existing snapshots. Restore leaves it disabled. External originals are never edited. Removing a private override can expose an enabled global skill of the same name.

## Discovery and storage

The global home directory and each registered workspace are checked for `.agents/skills`, `.codex/skills`, `.claude/skills`, `.agent/skills`, `.gemini/skills`, `.cursor/skills`, `.dsh/skills` and `.superagent/skills`. Global discovery additionally checks `.gemini/config/skills`, `.gemini/antigravity/skills` and skill directories in Codex, Claude and Antigravity plugin caches. The shared Codex and Antigravity root is visited once. External discovery manifests and arbitrary paths are not followed.

A package needs a UTF-8 SKILL.md with YAML metadata, a lowercase kebab-case name and a nonempty body. Original files and vendor metadata are preserved. Claude invocation flags are respected. Vendor-specific hooks, tools, models and permissions are not installed. Check scripts before enabling a package. Imported content is trusted local code, not sandboxed by the manager.

Links, junctions, hard-linked files, special files and selected private metadata (including .git and .env) cause rejection. Discovery is bounded to eight directory levels, 8000 visited directories per root workspace and 1000 results. A package is limited to 32 MiB, 1000 entries, depth 16 and a 1 MiB manifest. A complete copy is checked before publication. Updating and loading verify package hashes.

The library is stored under `$DSH_HOME/skill-manager/` (the Windows launcher defaults to `~/.dsh-superagent/skill-manager/`). Back up `registry.sqlite` and `packages/` together with all profiles using this home stopped. The UI and API are for a single trusted operator. Project scope is an organization and resolution mechanism, not user access control.

## Integration

Inject the optional Cordis service `skillManager`. Its public TypeScript contract is exported from the package. `registerWorkspace` returns a disposer. Use `list()` for workspace IDs and skill IDs. The empty workspace ID denotes global scope, and `discover('*')` scans all scopes. `resolve(workspace, bindings)` checks effective enablement and optional revision pins. `snapshot` returns stable IDs, revision numbers and hashes. `loadSnapshot` reopens a previously locked package in the same workspace, including after deletion. Retain only snapshots from trusted execution records. The workflow v1 template grammar is unchanged. In v2 the workspace registration can supply `lockedSkills(sessionId)` for a workflow worker. A list restricts this provider to those snapshots, an empty list masks all managed skills, and an undefined result keeps ordinary live selection.

The authenticated Web endpoint is `/skill-manager/api`. It requires a same-origin request and the header `x-skill-manager: 1`. GET lists metadata. POST accepts scan, inspect and revision-checked change requests. No endpoint executes scripts or overwrites the external source.

## Skill collections

Open **Collections**, choose a scope and create a collection from imported skills. A global collection accepts global entries. A project collection accepts visible global and project entries. Names are stable lowercase IDs. The title and membership can change. Each member follows the effective project revision unless pinned. Editing or deleting a collection does not change or enable any skill.

The authenticated change API supports `save-collection` with workspace, name, title and members (skill IDs with optional revisions) and `delete-collection` with workspace and name. Both use the shared catalog generation for optimistic concurrency. The service exposes `queryCollections(workspace)` with scoped references and membership, without filesystem paths. SuperAgent roles and modules accept `collections: [global:quality, project:api-review]` and lock member packages at launch.

## Read-only model integration

`querySkills(workspace)` returns project-effective summaries with version numbers, visibility and invocation flags. `readSkill(workspace, { id, revision? })` verifies enablement, model invocation and package integrity, returning name, ID, revision and content. Neither query returns package paths, project policies or file inventories. SuperAgent binds the workspace to the main session and exposes these operations through `skill_list` and `skill_read`. Model queries cannot scan or change the library.

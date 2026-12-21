# Local issues on Windows and Linux

A local profile manages one trusted Git repository by default, or several in multi-project mode. The operator drafts issues in the web panel and explicitly sends work to the agent. New sessions are grouped by project. Task execution can use a separate worktree or the project checkout. GitHub, a remote and the gh CLI are optional. Model inference still uses the provider configured in DeepSeek Harness (DSH).

## Windows quick start

From the checkout, use PowerShell 7 and Git for Windows. The launcher looks for Node.js `^24.22.3 || >=26.13.1` on PATH and in the standard per-user DeepSeek Harness desktop installation. It does not install Node.js or Git. For multi-project mode the same command handles first use and subsequent launches.

```powershell
./scripts/dsh-superagent.ps1 start -MultiProject
```

For a single project, provide the Git working tree root with at least one commit on first use. Relative paths are resolved from your current directory.

```powershell
./scripts/dsh-superagent.ps1 start -Repository 'D:\dev\my-project'
# Subsequent launches
./scripts/dsh-superagent.ps1 start
```

- The launcher keeps the exact pnpm release pinned in `package.json` under `.artifacts/pnpm-<version>`. It uses npm to download that copy, with Corepack or pnpm as a fallback. First use may require network access. The same private entry point handles builds, dependency installation and Harness plugin operations, even when a different pnpm is on PATH. No global installation is changed.
- It installs missing or changed dependencies with `pnpm install --frozen-lockfile`. The first run with this launcher builds all three plugins with `pnpm build`. Later starts compare source, shared UI, build settings, dependency files and generated JavaScript against the last successful build in `node_modules/.dsh-superagent-build.json`. An up-to-date profile can start without fetching packages.
- Use `init` instead of `start` to prepare only. Both commands save new settings before registering plugins and repair missing local links or bundle registrations on subsequent runs. If a plugin operation fails, resolve the reported problem and repeat the command. Windows links use `link:D:/path/to/checkout` so pnpm treats them as local paths.
- A recognized, empty Harness Web template left by an earlier failed setup can be completed with the original arguments. For a custom profile name, repeat `init` with `-ProfileName`. If the profile is unrecognized, points at a different installation, or your data directory has no matching configuration, check `DSH_HOME`, the profile name and backups. Keep the state directory intact.
- [MCP Manager](../packages/dsh-mcp-manager/README.md) has its own sidebar entry. New services and tools start disabled. Review them on the host before authorizing Workers. Existing Linux profiles can add the new plugin with the MCP Manager link command below, substituting their profile name.
- `status` does not install, build or initialize anything. `install-skills` still adds the independent Skill Manager to an existing profile.

The PowerShell launcher defaults to `~/.dsh-superagent` to keep SuperAgent separate from DeepSeek Desktop. It links this checkout under `profiles/superagent-local` and stores the database and worktrees under `state/superagent-local` within that home. Configure your model separately on first use.

An explicit `DSH_HOME` takes precedence for both `init` and `start`. The launcher leaves existing profiles and data in `~/.dsh` untouched. To reopen an older installation in that directory, set `$env:DSH_HOME = "$HOME\.dsh"` in the terminal before starting. This opts back into the shared home. To use the isolated default, run the launcher in a terminal where `DSH_HOME` is unset.

Use `-ProfileName` for a different profile, `-StateDir` for a new private directory outside the target repository, `-BaseRef` for a named branch or commit, and `-Port` to change the loopback port from 3082. These settings apply when creating a profile. Startup preserves an existing profile and its data.

Start runs in the foreground. Open the URL printed by DSH, continue past the preview notice, configure your model in DSH and select **Superagent → Issues**. Keep the URL private. Use Ctrl+C in the foreground console to stop. To check the live instance from a second terminal, run the following with the configured port.

```powershell
pwsh -File ./scripts/dsh-superagent.ps1 status -Port 3082
```

The existing Python and tmux service manager is for Linux. Windows uses the foreground launcher. For a Windows GitHub installation, follow [deployment](006-deployment.md) with a dedicated Windows user, the absolute path to that account's gh.exe and a PowerShell prepare command using `$env:DSH_SUPERAGENT_DIR`. Keep the authentication directory specific to the agent. Windows CLI wrappers are for PowerShell 7. Native programs invoked by absolute path can bypass them.

## Trusted LAN access

Local-only mode remains the default. Stop the current instance before changing modes and keep the same profile and DSH home. Skip `init` for an existing installation. After rebuilding, choose one start command. Omit `-MultiProject` for a single project.

```powershell
# Discover one private IPv4 address
./scripts/dsh-superagent.ps1 start -MultiProject -Lan

# Or select the computer's actual LAN address
./scripts/dsh-superagent.ps1 start -MultiProject -Lan -BindAddress 192.168.5.81

# From another terminal on the server
./scripts/dsh-superagent.ps1 status -Lan -BindAddress 192.168.5.81
```

Use `-Port` on both LAN commands for a custom port. LAN mode applies a temporary Harness webserver overlay with port 3082 by default, independent of the saved local port. It listens on the chosen IP only. Use that IP on the host computer too. After stopping, start without LAN options to return to the original profile and port.

1. On the host, open the private login URL printed by Harness. Keep its token secret.
2. On a trusted device on the same network, open just the root URL, for example `http://192.168.5.81:3082/`, and request pairing.
3. In **Settings → Remote connection** on the host, compare the codes and approve only the matching request. A paired device has owner access, including the ability to run commands. Use device management to sign it out. Harness also provides QR login.
4. If connection times out, check the selected network, client isolation and proxy settings. The launcher leaves Windows Firewall unchanged. If an inbound rule is needed, restrict it to the Private profile, selected local address, TCP port and trusted clients on the local subnet. Avoid public networks and router port forwarding.

The launcher uses HTTP. Credentials travel unencrypted. Use only on a trusted network. For a custom HTTPS deployment, use Harness with its TLS options and a certificate trusted by each client. See [Harness remote connection](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/remote-connection/README.md).

Automatic discovery excludes loopback, non-private addresses and common virtual interface names. When no unique candidate remains, check the listed addresses and specify the IP assigned to the intended interface. Only IPv4 addresses in `10.0.0.0/8`, `172.16.0.0/12` or `192.168.0.0/16` are accepted. Recheck after a DHCP change.

The Linux tmux launcher accepts the same options on `start`, `restart` and `status`. Omit `--bind-address` for discovery. The LAN address determines the health-check URL. Omit `--url` in this mode.

```bash
./scripts/dsh-superagent start --profile superagent --lan --bind-address 192.168.5.81 --port 3082
./scripts/dsh-superagent status --profile superagent --lan --bind-address 192.168.5.81 --port 3082
```

## Upgrading an existing checkout

Stop the current server after workers finish. Back up the entire DSH home and any external state directories or Git repositories. Keep the same OS account, profile name, home and paths. On Windows, run the same PowerShell start command after updating the checkout. On Linux, rebuild with `pnpm install --frozen-lockfile` and `pnpm build`. For a linked profile the original start command remains valid. To check or repair only the [independent Skill Manager](../packages/dsh-skill-manager/README.md) on Windows, run `./scripts/dsh-superagent.ps1 install-skills -MultiProject`. Omit `-MultiProject` for a single repository. Avoid passing `--from-default-profile` to Harness for an existing profile.

```powershell
# Existing multi-project profile
./scripts/dsh-superagent.ps1 start -MultiProject
# From a second terminal
./scripts/dsh-superagent.ps1 status -Port 3082
```

For a single project omit `-MultiProject`. The terminal status check returns health states and setup codes. Open the private URL printed by Harness to view full details. If a browser tab was left open, reopen it from the new URL. The package version of the SuperAgent plugin and the Harness CLI version are separate. Check the latter in the checkout with `pnpm exec dsh --version` using a supported Node version.

## One instance with several local projects

Use PowerShell 7 from the checkout.

```powershell
./scripts/dsh-superagent.ps1 start -MultiProject
```

This selects the separate `superagent-projects` profile. The default port is 3082. If another server is using it, stop that server or pass a different `-Port` at initialization. Use the URL printed at startup.

On Linux, follow the manual profile steps below using a new profile name and replace the plugin configuration with the following. Keep the web server bound to loopback.

```yaml
- id: dsh-superagent
  config:
    stateDir: /home/me/.dsh-superagent/state/superagent-projects
    multiProject: true
```

* On first launch, the server creates a Git repository with an empty initial commit under `<stateDir>/Default`. On Windows the default location is `$HOME\.dsh-superagent\state\superagent-projects\Default`. You can send a task straight away once your model is configured. The panel starts on Default.
* Open **Projects & accounts → Add project → Choose folder** and select the root of a trusted Git working tree on the SuperAgent host. Harness opens the system folder picker on a local Windows desktop or a browser-based host directory list in LAN mode. You can also paste an absolute path. Cancelling keeps the previous path.
* Confirm with **Add and switch**. The repository needs a commit. The folder name becomes the display name. Open **Optional settings** to change it or override the base revision (default `HEAD`). Registration checks the path and revision and leaves the checkout untouched. Existing projects reopen on startup. A missing checkout leaves its own project waiting for setup.
* Use the selector to switch in the current tab. Other tabs and running tasks keep their project. Save an Issue draft before switching. Each project has its own issue numbers, policy, prompts, model selection, pause switch, worker limit, sessions and worktrees. Settings and history live in `<stateDir>/projects/<id>/orchestrator.sqlite`. Adding a checkout starts a new history. Existing single-project data stays in its original profile.
* **Global worker limit** defaults to 3 and accepts 1–64. The selector shows each project's active and queued counts. A project also respects its own worker limit in **Settings → Execution**. Ready projects take turns starting queued work. Reservations, automatic retries and follow-up wakes share capacity. Reducing the limit lets current work finish. The limit applies to scheduled Workers. It does not limit the main orchestrators, manual DSH chat activity or model requests.
* Projects share one OS account, DSH provider configuration, deployment limits and worker PATH. Blocked command names are saved per project and combined for the process. Only group repositories that can safely share this access. Back up the entire state directory, including `projects.sqlite`, and each external repository.
* Management requests require an authenticated Harness browser session. Requests without a project header use Default. To target another project, send `x-orchestrator-project` with its stable ID from `GET /orchestrator/api/state` alongside the existing management header. Unknown IDs are rejected. Register with `POST /orchestrator/api/projects` and a JSON object containing `name`, `path` and optionally `ref`. Change the global limit with `PUT /orchestrator/api/projects/limit` and `{"limit": 3}`.

### Mixing local and GitHub Issues

Start the existing multi-project profile after rebuilding. Skip initialization. **Default** and existing projects retain their local issues. You can keep one checkout local and use GitHub Issues in another.

1. Sign in to GitHub.com with a trusted GitHub CLI installation. Give each account its own configuration directory. In a separate PowerShell window run the following for each account, changing the directory name.

   ```powershell
   $env:GH_CONFIG_DIR = Join-Path $HOME '.config/gh-superagent-bot'
   gh auth login --hostname github.com
   gh api user --jq .login
   $env:GH_CONFIG_DIR
   ```

   On Linux, set `export GH_CONFIG_DIR="$HOME/.config/gh-superagent-bot"` before the same login and identity checks. Use a shell without token overrides. SuperAgent clears inherited GitHub token variables for managed requests.
2. In **Projects and accounts → Accounts → GitHub accounts**, enter a label, the CLI executable and the absolute configuration directory. Verify the login. Credentials stay with the CLI. If a login expires, sign back in as the same user in the same directory and verify again. You can remove an account after unbinding its projects and restarting. Removal leaves the CLI login intact.
3. In **Add project**, select the local checkout, choose **GitHub Issue** and confirm the account. SuperAgent reads the repository name from the local Git `origin` (GitHub.com HTTPS or SSH). If no `origin` exists, enter `owner/repo` manually. For an existing project choose **Configure source** without adding the checkout again. The account needs push permission. Multiple projects can use one account. A repository belongs to one project to keep issue histories distinct. Update your local base before starting work.
4. Open **GitHub Issue**, select an issue or search by number, then choose **Dispatch task → Workflow**. Preview a template and approve the plan. Changes to the title, body or open state can invalidate a plan. Review results in the panel. Create or edit issues and post public comments on GitHub. Panel dispatch and workflow output stay local. Panel dispatch never automatically pushes or creates a pull request. For native mention handling, configure the project's GitHub source allowlist. Native replies use its bound account.
5. To change an existing project's account or source, finish outstanding work, choose **Configure source**, save and restart the instance before sending new work. Dispatch for this project pauses until restart. Local data stays in `projects/<id>`, GitHub data in `github-projects/<id>` under the state directory. Each has its own settings, sessions, issues and run history. Switching back restores that source. To use a different GitHub repository, register a different checkout as a new project.

If detection fails, use **Retry detection** or type `owner/repo`. An "Unknown operation" response after an upgrade usually means the server still runs the previous version. Restart SuperAgent, then refresh the browser. Saving still checks the selected account, repository and any existing origin.

To unregister an idle project, select it and choose **Remove project** and confirm. Default stays registered. This releases the account and stops the project without deleting the checkout or databases. Register the same directory and source again to recover its history. The original GitHub repository identity stays reserved to protect issue history.

### GitHub Issue cache and background refresh

Open **GitHub Issue** to read the project's SQLite snapshots. The first visit starts a background fetch. Empty results during the first sync are provisional. The panel shows the last successful check, retry time and history availability. Scroll down to hold the current rows in place, then use the update prompt to accept changes. **Refresh** checks the list, **Refresh issue** checks one Issue. Neither operation dispatches work.

- Search cached titles immediately, or enter `#37` or `37` for an exact lookup. While history is incomplete, **Search GitHub** imports up to 100 matching remote results into the same cache. **Sync history** keeps fetching older pages after leaving the panel. Ordinary visits fetch older pages gradually. Pull requests are excluded.
- Visible list reads request updates after 60 seconds, detail reads after 30 seconds. Recently visited projects refresh about every ten minutes and stop after 30 minutes of inactivity. Successful pages persist across restarts. Incremental sync overlaps timestamps and advances the checkpoint only at the end of a successful batch.
- The profile allows three ordinary sync jobs, at most two per GitHub account. Dispatch and approval checks have an independent slot. Rate limits pause requests for the affected account. Network failures retain cached data. Changed identities and revoked repository access lock snapshots pending verification. A missing remote Issue can retain its local history.
- Direct dispatch and workflow operations that require fresh data still perform unconditional remote reads. Failed checks block execution. Pause and cancel remain local. Local Issue projects never schedule GitHub sync jobs.
- The existing list and detail endpoints include optional `sync` metadata. Use `GET issues/sync/status`, `POST issues/sync` with `{"kind":"refresh"}`, `{"kind":"history"}` or `{"kind":"search","query":"..." }`, and `POST issues/:id/sync` for a single refresh. Use the project header on every request.

The management API accepts `POST projects/remove` with the selected project header and matching `id`. Use `POST projects/detect` with `path` to read the local GitHub repository name. Use `POST projects/accounts` with `kind: "add"`, `name`, `cli` and `configDir`, or `kind: "check"` or `"remove"` with `id`. Pass `github: {accountId, repository}` when creating a project. Send `PUT projects/source` with that field or `github: null` and the target project header to change the binding.

### GitLab

In a multi-project profile, each checkout has one Issue source. GitLab.com and self-managed instances use read-only REST v4 requests. No GitHub or GitLab CLI is required. The panel never posts comments, changes status, opens merge requests or starts pipelines. Dispatch, conversations and approvals stay local.

1. Open **Projects and accounts → Accounts → GitLab accounts** on loopback or HTTPS. Enter a label, the HTTPS site root (such as `https://gitlab.com` or `https://git.example.org:8443/gitlab`) and a personal, project or group access token with [read_api](https://docs.gitlab.com/security/tokens/access_token_scopes/). Omit `/api/v4`. The token identity needs access to the project and its issues. For enterprise TLS, configure the host's trusted CA bundle before starting Harness. The client rejects redirects, including SSO login pages. **Check login** tests the account. Token updates must identify the same user.
2. In **Projects → Add project** or **Configure source**, select **GitLab Issue**. Choose the account and verify the project inferred from the local Git origin. HTTPS and SSH addresses can include nested groups. For mirrors or missing origins, enter the numeric project ID or full path such as `team/tools/editor`, or search your memberships. Verify the selection before saving. A source change on an existing checkout requires idle work and a restart. The site and numeric project ID are reserved for that checkout to protect history.
3. Under **Sync scope and dispatch rules**, choose required and excluded labels, issue types, milestone or assignee (`me` means the token identity). Lists use commas. Confidential issues are excluded by default. Opting in allows content to enter the local database, model context, conversation and workflow history. Reducing scope hides previous snapshots from the active issue list. Existing local history is retained. Use separate profiles and OS users across trust boundaries.
4. Open **GitLab Issue**. Search by title, description, `#37` or the bound project's issue URL. Combine filters such as `label:"some bug" assignee:me milestone:"Release 1" state:opened`. The number is the project's IID. Background refresh updates the persistent cache. Older pages load progressively, with keyset or offset pagination. Periodic reconciliation removes missing issues from the active view. A network failure leaves cached results available for browsing. An access failure locks the affected snapshots. Projects on the same site share a refresh budget and rate-limit cooldown.
5. Choose **Dispatch task → Direct** or **Workflow**. Only open issues in non-archived projects that satisfy all dispatch conditions are eligible. The host verifies identity, scope, revision and availability before dispatch, approval and each new workflow batch. An active issue cannot be dispatched from a second checkout on the same instance. If a plan becomes stale, cancel and preview a new plan. Pause and cancel are local operations.

The profile stores snapshots under `gitlab-projects/<id>` and credentials under `gitlab-credentials`. Windows uses CurrentUser DPAPI. Unix stores plaintext with directory mode 0700 and file mode 0600. Protect backups and the host OS account. Unbind projects and restart before removing a bound account.

The management API accepts `POST projects/gitlab/accounts` with `kind` set to `add` (name, site, token), `check`, `rotate` or `remove` (id, plus token for rotation). Use `POST projects/gitlab/detect` with `path`, or `POST projects/gitlab/discover` with `accountId`, `query` and one-based `page`. Send this field to `POST projects` alongside the local path and name, or to `PUT projects/source` for the selected project.

```json
{
  "gitlab": {
    "accountId": "<registered account UUID>",
    "project": "team/tools/editor",
    "filters": {
      "labels": ["Backend"], "exclude": ["blocked"], "types": ["issue"],
      "assignee": "me", "milestone": "Release 1", "confidential": false,
      "dispatchLabels": ["ready"], "assignedToMe": true
    }
  }
}
```

All filters are optional. Across Issue sources, the project's main agent can use `issue_list`, `issue_search`, `issue_read` and `issue_status`. Pass the returned numeric ID as `issueId`. Remote results may be partial while sync is pending. The queries do not dispatch work. `workflow_run` reserves an issue for manual approval. Execution agents have no access to these management tools.

### Jira Cloud and Data Center

Use a multi-project profile. Each checkout uses one Issue source. Jira only reads project metadata and issues. Dispatch, conversations, approvals, worktrees and deliveries stay local. SuperAgent does not post comments, create issues, change Jira status or automatically dispatch incoming issues.

1. In **Projects and accounts → Accounts → Jira accounts**, verify and add a user. Enter credentials through the loopback panel or HTTPS. Use an account with read access to the intended projects. Verify login again or update the token in place when it expires.
   - For **Cloud**, enter the site root such as `https://team.atlassian.net`, the Atlassian email and an API token. Check **Scoped API token** for tokens that use the Atlassian gateway. SuperAgent resolves the tenant before sending credentials. This profile is for private operator-run use. Review [Atlassian's authentication requirements](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/) before distribution.
   - For **Data Center**, enter the HTTPS base including any context path, such as `https://jira.example.org/jira`, and a [personal access token](https://confluence.atlassian.com/enterprise/using-personal-access-tokens-1026032365.html). SSO redirects are rejected. If the site uses an enterprise CA, configure Node's trusted CA certificates before startup.
2. **Add project** with a local Git checkout or use **Configure source** on an idle project. Select **Jira Issue**, choose an account, then load the project list or enter a key such as `ME`. No GitHub origin or CLI is required. An existing binding change pauses dispatch until restart.
3. Optionally add a JQL condition such as `component = "Editor" AND labels = ready`. The host adds a project predicate and ordering. Leave it empty for the entire project. To limit dispatch to particular statuses, enter comma-separated names exactly as returned by Jira. The Done category always blocks dispatch. Multiple checkouts may use different filters for one Jira project. The profile checks for other active work on the same site and external issue ID.
4. Open **Jira Issue** to start background refresh. Search cached titles or enter an exact key such as `ME-37`. Use **Sync history** for older pages. The panel stores plain text from Cloud documents and Data Center descriptions. Follow the key link to see the original formatting. Jira status and Agent progress are independent.
5. Use **Dispatch task** for direct assignment or a workflow. Workflow previews still require human approval. Before dispatch and approval the service reads the issue by stable ID, verifies its project, evaluates the bound JQL if present, and checks status and revision. A changed issue requires a new preview. Later Jira workflow batches pause on failed verification. Pause and cancel remain local.

Snapshots and history live under `jira-projects/<id>`. A site and project ID are reserved for that checkout to protect earlier history. Switching accounts or filters hides old snapshots until they are seen again. Periodic full scans reconcile membership changes missed by incremental searches. Offline snapshots are for browsing only. Historical conversations, tickets and workflow snapshots are retained as local operator data. Use separate profiles and OS users for different trust boundaries.

The profile stores credentials separately under `jira-credentials` using Windows CurrentUser DPAPI or private Unix files (directory 0700, file 0600, plaintext). Protect the profile and backups. Code running as the service OS user can access that user's secrets. Rebind or remove projects before deleting their account.

The authenticated management API accepts `POST projects/jira/accounts` with `kind` set to `add`, `check`, `rotate` or `remove`. Add takes `name`, `site`, `deployment` (`cloud` or `dc`), `token`, and for Cloud `email` and optional `scoped`. Other actions take `id`, with a new `token` for rotation. Use `POST projects/jira/discover` with `accountId` and `offset`. Send `jira: {accountId, key, jql, statuses}` to `POST projects` or `PUT projects/source` with the selected project header. Use numeric IDs returned by the Issue list for operations. The main Agent can search by key with `workflow_status` and its `query` argument.

## Manual profile setup on Linux or Windows

Build the bundle, create a **new** DSH web profile and link this checkout as described in [deployment](006-deployment.md). The profile creation command with `--from-default-profile` overwrites existing profiles. Use a fresh name and a dedicated state directory for each checkout. Example for a new Linux installation:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec dsh --profile superagent-local --from-default-profile web --dump-config >/dev/null
pnpm exec dsh plugin --profile superagent-local add "link:$PWD"
# Optional independent skill manager
pnpm exec dsh plugin --profile superagent-local add "link:$PWD/packages/dsh-skill-manager"
pnpm exec dsh plugin --profile superagent-local add "link:$PWD/packages/dsh-mcp-manager"
```

Set the profile's `cordis.patch.yml` to the following, using absolute paths appropriate to the host.

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3082
- id: dsh-superagent
  config:
    stateDir: /home/me/.dsh/state/my-project
    localRepository: /home/me/src/my-project
    localRef: HEAD
```

Run `pnpm exec dsh --profile superagent-local --no-open`. Omitting both `multiProject` and `localRepository` keeps the existing GitHub setup, account checks and PR flow. Never reuse a GitHub state directory for local work or point an existing local profile at a different checkout. The host checks the binding before resuming sessions.

## Issue workflow

1. Save a title and Markdown description. A draft or **Add comment** creates no trigger. Discussion is visible as context, including comments recorded without dispatch.
2. In **Dispatch task → Direct**, choose **Assign current issue** with an empty message to submit the current title and description. With text in the input, **Send to agent** submits that text as the instruction. Each explicit submission snapshots the Git base commit and passes through the existing policy and routing logic. The local source starts with `operator` allowed. Removing it disables dispatch. Pausing processing queues work.
3. Open the linked ticket to inspect the session, retry or stop it. Follow-ups keep the active ticket's execution environment. Finish or stop that ticket before choosing another environment.
4. Review the worker's summary, branch, directory and recorded commit. For code changes the worker must commit before reporting ready. Expand the commit in the panel to view its diff or copy a Git command for the full patch. Analysis tasks may finish with an unchanged HEAD. Review and merge manually. Keep any worktree with unreviewed changes.
5. Closing an issue blocks new dispatches and preserves comments and pending deliveries. It does not cancel existing tickets. For direct assignment, reopening creates no work until another explicit send. In an approved workflow, reopening allows queued nodes to resume.

### Reading issues and reports

Local descriptions, comments, agent replies, ticket reports, workflow summaries and deliveries use the same GitHub-flavored Markdown reader. **Contents** lists the document headings. Use the arrow beside a heading to fold its section, or jump to a nested heading to reopen its parents. **Reading mode** opens a wider view. Language labels on fenced code blocks enable highlighting for supported languages. **Copy code** copies the text without formatting. Images become links so opening an issue does not load external media.

Link to source with `[implementation](src/app.ts#L12-L18)`, `[test](tests/app.ts:42)`, or an absolute host path such as `[report](D:/dev/My%20App/docs/report.md#L4)`. Open the link to inspect the current file in a read-only viewer. The highlighted lines refer to the file on disk at click time. Use the delivery diff for the recorded revision. Relative paths in a ticket report or delivery start in the execution workspace and fall back to the checkout. Issue descriptions use the checkout. A reply with a single linked ticket can also resolve its workspace. GitHub and GitLab descriptions keep repository links.

File previews require an authenticated session on the host or over HTTPS. The server accepts selected UTF-8 source and document types up to 512 KiB and 12,000 lines inside the current checkout or associated worktree. Hidden paths, links, common secret filenames and binary data are excluded. Use only trusted projects and accounts. Code highlighting falls back to plain text for unknown languages or blocks over 64,000 characters.

### Execution environment

Choose an environment in **Dispatch task**. The direct dispatch preview shows the choice before sending. Local, GitHub, GitLab and Jira issues in a bound project use the same controls.

| Choice | Directory and permissions |
| --- | --- |
| Automatic | Direct dispatch uses language cues such as “只评估” or “review” to select read-only analysis. Other requests default to isolation. Workflow dispatch follows the step settings. |
| Read-only analysis | Inspect the live checkout, including uncommitted files. No shell, file writes or subagent delegation. An approved workflow revision outside the checkout uses a separate read-only worktree. |
| Isolated worktree | Start at the pinned Git revision on a private ticket branch. Uncommitted checkout changes are excluded. |
| In-place development | Explicitly allow writes and commits on the current local branch. Start with a clean checkout at the approved base. A branch change, revision mismatch or dirty checkout blocks launch. Cancelling does not undo changes. |

Harness groups new main and worker sessions under the project's repository, even when their tools work in separate directories. After upgrading, the main agent starts a new project session. Historic session headers and logs remain under their original workspaces. Existing tickets keep their recorded environments.

In a v2 workflow, set `environment` on an agent or task-graph step to `auto`, `read-only`, `isolated` or `in-place`. Generated tasks inherit the graph setting. An explicit dispatch selection overrides step defaults. Read roles remain read-only, including planners and reviewers. Select a read-only workflow for analysis. A code step cannot run with read-only access. Check the branch shown before approval. If an isolated predecessor has produced a commit absent from the checkout, continue in isolation or prepare the reviewed base manually.

## Smart workflows

Use the **Workflows** tab for [v2 roles, contracts, reusable modules, versioning and simulations](workflow-templates.md). The existing v1 editor and saved plans below remain available.

Open a local, GitHub, GitLab or Jira issue and choose **Dispatch task → Workflow**. Switching between Direct and Workflow preserves the additional instructions until you submit. The workflow captures these instructions separately from the issue body and passes them to the planner and each task. Previewing a plan reserves the issue for that workflow. Finish or cancel it before dispatching again. Pending direct requests and open tickets also prevent starting a workflow. An open direct ticket accepts new follow-up instructions. **Add comment** on a local issue saves a note without dispatching.

GitHub descriptions support tables, task lists, code blocks, quotes and expandable details. Wide tables scroll within the description. Markdown image links open on demand to avoid background requests to third-party servers.

1. Choose a published workflow and preview its plan, or select the v1 Feature template to use **Edit template and roles**. The JSON editor starts with a complete example. Change its `id` to save a new project template. Saving a template does not start work.
2. Choose **Plan with an agent** for automatic decomposition in a read-only worker, or **Plan from template** to open the template tasks immediately. A real model is required for planning with an agent and for running tasks. Each issue can have one active run.
3. Check the proposed task array, particularly the role, dependencies, acceptance criteria and write paths. Edit the array if needed and choose **Approve and run**. No implementation starts before this step. Issue edits and later changes to templates or skills apply to new runs. To change a running plan, cancel it and start another.
4. Follow the node links to their executor sessions. **Execution snapshot** shows the original issue, template, skills, model defaults, prompt and policy revisions, approved tasks, attempts and commit IDs. Select earlier runs from the history menu.
5. Inspect the final changes with the displayed `git diff` command. The workflow never pushes or automatically merges isolated work. In-place steps commit directly on the selected branch. Keep the local refs and worktrees until you have reviewed the results.

### Template and stage contracts

Use `apiVersion: 1`, a project-unique `id`, a display `name`, a read-only `planner` role ID, `parallelism` from 1 to 16, `roles` and `tasks`. Role and task IDs start with a lowercase letter and allow lowercase letters, digits and hyphens up to 40 characters. The task ID `planner` is reserved.

A role has `id`, `instructions`, `access` (`read` or `write`) and a nonempty `skills` list of project stage names. Choose from `analysis`, `planning`, `design`, `implementation`, `testing`, `review`, `refactor`, `documentation` and `delivery`. The selected skills include enabled plugin and project overrides. Optional `model` accepts `provider`, `model` and optional `reasoningEffort` using the configured Harness identifiers. Otherwise the executor model setting at start applies, falling back to Harness selection when unset.

Each task has `id`, `title`, `role`, `contract`, `dependsOn` (task IDs), `writes` (literal relative files or directories, or `*` for the entire repository) and `acceptance` (nonempty list of criteria). Use forward slashes even on Windows. A plan has 1–16 nodes. Validation rejects cycles, unknown dependencies and incompatible permissions.

Workers read `ticket/<id>/workflow` through `orchestrator_read`. The v1 JSON input includes the issue, run and attempt, task and role, original and current base commits, previous attempt and direct dependency outputs. `ticket/<id>/changes` returns a paginated diff from the original base. Report `ready` with a JSON string in `orchestrator_report.summary` matching the output shape below. Invalid reports leave the ticket open for correction.

| Contract | Access | Required JSON output |
| --- | --- | --- |
| `plan.v1` | Read | `{"tasks":[...]}` using the template's roles |
| `analysis.v1` | Read | `{"summary":"...","recommendations":[]}` |
| `code.v1` | Write | `{"summary":"...","checks":["command and result"]}` with committed changes |
| `review.v1` | Read | `{"summary":"...","verdict":"approve","findings":[]}` or verdict `changes_requested` |

### Scheduling and recovery

Independent nodes may run in parallel up to the run, project and global limits. Overlapping write paths are serialized, including parent directories and case variants. Each attempt uses a separate ticket and session. In-place writes run serially within the workflow. New nodes start at the latest verified integration commit, which includes all completed dependencies and may include other completed work. A read-only role has restricted tools and must keep its original HEAD. Write roles must produce linear commits within their approved scope. The host checks the resulting path diff before integration. These controls do not provide an OS sandbox.

Divergent task branches use a three-way merge in a temporary index. Integration uses Git objects and local refs under `refs/superagent/runs/`. A conflict, unexpected path, failed worker or requested review change blocks that node and its dependants. Other independent work may proceed. Check the error and the original ticket before choosing **Retry task**. An isolated retry starts a new worktree from the latest integrated commit with the previous attempt recorded. It does not copy uncommitted edits. A review that needs new implementation work requires a revised plan or manual changes.

**Pause dispatch** holds new nodes. Already dispatched tickets can continue. **Cancel workflow** stops unfinished tickets and keeps history. After a restart the runtime reopens recorded tickets and pending deliveries. The database transaction that creates each ticket also records its attempt. Resume a paused run explicitly. Back up both the project state directory and the Git repository, including local refs.

## Operational limits

Use a trusted single-user machine and a dedicated OS account. DSH workers can execute commands under the host account. Worktrees, prompt instructions, PowerShell wrappers and loopback HTTP checks do not isolate them from other local files, networks or management operations. Use OS permissions to restrict access to the state directory. Avoid shared or network storage. Back up the state directory with DSH stopped, and back up the Git repository separately.

The SQLite database gains additive tables only when local mode is selected. Local messages, idempotent requests and deliveries are stored with the existing ticket data. The local mode has no GitHub synchronization. A local profile still needs a usable provider and model before a real agent can process a request.

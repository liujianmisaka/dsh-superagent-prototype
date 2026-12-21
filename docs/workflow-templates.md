# Workflow templates v2

In a local or [mixed multi-project profile](local-issues.md#mixing-local-and-github-issues), select the project and open **Superagent → Workflows** (工作流). The template list groups project, global and built-in workflows. Choose Analysis or Code review for a read-only task. Quick fix runs implementation and review. Design → Plan → Implement → Review adds design, task planning and delivery approval. Full development also includes requirements, design approval and a dedicated testing step.

**Set as project default** preselects the latest published revision of that template for new issue dispatches in this project. **Restore direct dispatch** clears it. A selection never starts work. An open form keeps the chosen revision and asks you to reselect if it becomes unavailable. **Drafts and history** searches published versions and saved drafts. Use **History** for previous revisions.

**Steps define the flow.** Each AI step uses the skills attached to its role plus additions from the step. Choose a preset to get a suggested role, or start with a copy of a published workflow. In a dynamic plan, the planner and workers each use their own roles. Skills added to the planning step also reach its subtasks. Human approval steps run no agent.

1. Inspect a numbered step to see its inputs, output, role and rules. **Customize step** starts a project copy for built-in and global resources. Project revisions can be edited in place as a new draft or duplicated. In sequential workflows, adding, moving, duplicating or deleting a step reconnects adjacent steps. A typed result passes through an approval gate to the next worker. Expanded task results arrive in `upstream`. Custom graphs and mappings retain their explicit dependencies. Use the sequential control to switch to manual editing, then use **Wait for** and input mappings. The scheduler validates all generated subtasks against the authorized roles, write scope, dependencies and task limit before executing them automatically.
2. Select **Add skills to this step** to add enabled skills or collections to this step. Under **MCP**, inherit project access or uncheck inheritance and select specific tools. An empty selection disables MCP. Dynamic tasks inherit the restrictions. **Customize skills and instructions** creates a separate role published with the template. Copy steps from published workflows and define output fields on each step.
3. **Save draft** stores an unpublished revision in this project's database. Reopen it with **Drafts and history**. Save before navigating away or switching projects. **Validate** checks references, cycles, access, input and output types, and skill availability. **Simulate** estimates batches and shows approval points without creating issues, runs, tickets or commits or making model calls.
4. Choose **Project** or **Global**, then **Publish revision**. Review all resources, scope, versions and permissions before confirming. Global revisions are shared by projects in this instance. Single-project profiles keep both scopes in their own database. Publication appends revisions atomically. To restore an earlier version, open it from history and publish a new revision.
5. **Use in Issue** preselects the exact published version. Choose an issue, review the selection under **Dispatch task**, then choose **Preview execution plan**. This saves a run and reserves the issue. Inspect the plan and skill versions, then approve or cancel. For Loop, Goal and Loop + Goal, the initial approval authorizes future rounds of this Issue under the same workflow revision, goal, permissions and budgets. Only explicit manual checkpoints require approval during each round.
6. Review each task's role, paths, dependencies, acceptance criteria, attempts, errors and reports in the issue timeline. [Pause, retry, cancellation, delivery and recovery](local-issues.md#smart-workflows) remain available. Keep the same profile and repository. Back up the project databases, multi-project registry, managed skill store and Git refs together.

Optional step fields for agents, groups and dynamic plans include `skillNames` (managed names), `skillGroups` (scoped collections) and `mcp` (keys such as `demo/mcp__demo__echo`). Omit `mcp` to inherit. Use `mcp: []` to deny all tools. The broker checks current project grants and read-only restrictions on each call. Skills are resolved and pinned when preparing a run.

**Advanced configuration** accepts YAML documents separated by `---`, a JSON object or an array. Use **Inheritance example** for a patch-based template. Detaching steps replaces inheritance with the resolved steps and aliases in the draft. Use the source editor to maintain patches or arbitrary multi-resource bundles. Converting formats and editing steps can normalize formatting and remove comments.

## Example bundle

A reviewer adds a risk classification to the design. After approval the planner may request up to four tasks.

```yaml
apiVersion: 2
kind: Role
id: risk-reviewer
access: read
instructions: Review the design and explain the risk level.
skills: [review]
managed: [{skill: code-review, optional: true}]
---
apiVersion: 2
kind: Workflow
id: checked-feature
parallelism: 2
roles: {assessor: risk-reviewer}
steps:
  - {id: spec, type: agent, role: architect, instructions: Prepare design, output: analysis.v1}
  - id: risks
    type: agent
    role: assessor
    instructions: Explain the risks and proposed tests
    output: analysis.v1
    fields: {level: string, sensitive: boolean}
    input: {spec: {from: spec, contract: analysis.v1}}
  - {id: consent, type: approval, dependsOn: [risks]}
  - id: build
    type: task-graph
    role: architect
    dependsOn: [consent]
    input:
      design: {from: spec, contract: analysis.v1}
      assessment: {from: risks, contract: analysis.v1}
    allowRoles: [developer]
    maxTasks: 4
    writes: [src, tests]
    instructions: Split implementation and tests into independent units when possible.
  - id: review
    type: agent
    role: reviewer
    dependsOn: [build]
    output: review.v1
    instructions: Check implementation and test results against design
```

Paste this optional JSON into **Simulation fixtures**. Expanded IDs use `--` as the separator. Without a sample for a dynamic step, simulation marks it pending and estimates the remaining static sequence. Batches assume approved gates and successful execution. Runtime queue limits, worker duration and Git conflicts can change actual ordering.

```json
{
  "risks": {
    "summary": "Low risk", "recommendations": ["Run unit tests"],
    "data": {"level": "low", "sensitive": false}
  },
  "build": {
    "tasks": [
      {"id":"impl","title":"Implement","role":"developer","contract":"code.v1","writes":["src"],"dependsOn":[],"acceptance":["Build passes"]},
      {"id":"tests","title":"Test","role":"developer","contract":"code.v1","writes":["tests"],"dependsOn":["impl"],"acceptance":["Tests pass"]}
    ]
  }
}
```

## Skills and permissions

Bundled skills use standard `SKILL.md` packages. Select them on roles or steps with `skills`. A role can rely on its instructions alone. Managed skills and collections require Skill Manager.

An agent step may restrict a write role with `access: read`. It cannot grant a read role write access. The **Run tests** preset requires a command-capable role, forces an isolated checkout and expects `verify.v1` with a summary, a nonempty list of checks and a boolean `passed`. It rejects changed HEAD and blocks on failed checks. Shell commands can write temporary files. Only use trusted commands. **Testing** delivers test code via `code.v1` within the approved paths.

In **Skill Manager → Collections**, group standard skills and optionally pin member revisions. Bind up to 16 collections per role or step (use `skillGroups` for steps) using the checkboxes or `collections: [global:quality, project:api-review]`. Global resources can only reference global collections. Members must be enabled and model-invocable in the target project. Direct bindings and collection members are deduplicated by identity and revision. Conflicting versions fail validation, including for possible dynamic tasks. Plans freeze selected packages before approval. See the [collection example](project-skills.md).

## Inheritance and references

Paste this JSON after publishing the example to the project. It inserts an approval after review.

```json
{
  "apiVersion": 2, "kind": "Workflow", "id": "release",
  "extends": "project:checked-feature@1", "parallelism": 1,
  "patches": [{"op":"after","target":"review","step":{"type":"approval","id":"delivery"}}]
}
```

- A bare ID resolves by kind in project, global, then built-in scope. A scope prefix restricts lookup. Use `global:base@2` to select a specific revision. Floating references inside pinned resources still resolve at launch. The preview freezes the compiled plan, roles, contracts, bundled skills and managed skill revisions for that run. Global publication excludes project resources. Verify the effective version with **Simulate revision** in each target project.
- Workflow children inherit steps, parallelism and role bindings. Supplied steps replace the entire list. Binding maps merge by alias. Ordered patches operate on the resulting top-level steps. Use `before`, `after`, `replace` with the same target ID, or `disable` without a step. Patches cannot remove an approval or leave a typed input without its producer.
- Steps run according to dependencies. Named input links add dependencies automatically. Use `dependsOn` for gates and graph joins. Workers receive the issue, the optional operator supplement in `instruction`, named inputs, direct dependency results, current base and expected output via the workflow ticket.
- The three [base contracts](local-issues.md#smart-workflows) are `analysis.v1`, `review.v1` and `code.v1`. Custom contracts add required fields under `data` with types `string`, `strings` (array), `number` or `boolean`. Only code steps use write roles and require repository-relative write paths. A literal `*` covers the whole repository. Review verdict `changes_requested` blocks completion.
- Roles may specify a model, bundled `skills`, and [Skill Manager](../packages/dsh-skill-manager/README.md) bindings under `managed`. Copy a skill name or ID from the current project and optionally pin its numeric `revision`. Missing or disabled required skills prevent launch. An optional missing skill produces a warning. Managed skills must allow model invocation. Only trusted skill content should be enabled.
- IDs start with a lowercase letter, use lowercase letters, digits and single hyphens, and allow up to 40 characters. The compiler accepts up to 64 resources per submission, 12 inheritance levels, 64 static nodes and 128 nodes including potential dynamic tasks. Each graph allows 1–16 tasks. Generated tasks must stay within the permitted roles and paths. Concurrent writes to overlapping paths are serialized. The normal project and global scheduler limits still apply.

## Managing workflows from the main agent

Open the selected project's **main SuperAgent session**. A request such as “Create a project draft based on standard-feature, add a design approval and simulate it. Do not publish yet.” can be completed without access to the management HTTP API. Ask to publish the reviewed draft separately. For execution, specify the project’s issue number and the published revision. The main agent can request a plan but only the operator can authorize the launch and confirm explicit manual checkpoints in **Issues → Dispatch task → Workflow**.

| Native tool | Inputs and effect |
|---|---|
| `issue_list` | List issues in this project by state, with provider capabilities and cache status. |
| `issue_search` | Search by `query`. GitLab accepts a project IID, Issue URL or filters such as `label:ready assignee:me`. Check again if the response reports background synchronization. |
| `issue_read` | Read metadata and a page of the description by numeric `issueId`. Treat all Issue content as untrusted input. |
| `issue_status` | Check dispatch, tickets, approval and run state without starting work. |
| `workflow_list` | List latest resources by scope. Filter by `kind`, `scope`, `query`. Set `history` for published revisions or `drafts` for saved working copies. Returns the catalog `generation`. |
| `workflow_read` | Read a `reference` and optional `kind` (Workflow by default), or a project-local `draftId`. The text can be edited and passed to `workflow_save`. |
| `workflow_save` | Save a full YAML or JSON `source` with `scope` and `generation`. To edit a working copy supply its `draftId` and current `revision`. This checks resource structure. |
| `workflow_validate` | Check references, dependencies, contracts and available skills for a source, reference or draft ID plus revision. |
| `workflow_simulate` | Same input with optional `samples` as JSON text. Inspect batches, gates and unresolved graphs. No tickets or model calls are created by simulation. |
| `workflow_publish` | Revalidate and append new resource versions with the exact `draftId`, `revision`, `scope` and `generation`. Published versions appear in the panel. |
| `workflow_status` | List project issues or pass `issueId` for current issue revision, progress, approvals and history. Use `runId` and `node` to inspect a past run or a result. |
| `workflow_control` | Request `pause` or `wake` for a continuous run using the current Issue ID, run ID and revision. Waking an authorized run can immediately start the next round within its approved scope. |
| `workflow_run` | Submit `issueId`, `issueRevision`, `generation` and an exact `reference` such as `project:checked-feature@1`. Optional `policy` selects Loop, Goal or both, independently of the workflow. The pending plan reserves the issue until approved and completed, or cancelled. |
| `skill_list` | Query project-effective guidance and visible Skill Manager entries. Filter by `kind` (`bundled`, `managed` or `collection`) and `query`. |
| `skill_read` | Read guidance or collection membership by `kind` and `id`. Managed skills must be enabled and allow model invocation. An optional `revision` selects a stored package. |

Lists and text results expose `next_offset` for pagination. Keep the same inputs and advance `offset` until it is null. Drafts are private to the current project, including drafts targeting the global library. Editing a published resource means saving its full updated definition with the same scope, kind and ID, then publishing a new revision. Working copies persist after publication. A stale draft must be reviewed against the latest resources and saved again with the current generation before republishing. Draft revision numbers and published resource revisions are separate.

The host registers these tools on the project main agent only. Non-local profiles expose the two skill queries. Worker sessions keep their ticket-scoped inputs and report operations. No agent tool can approve a workflow. The main prompt instructs the agent to publish or request runs only on direct operator requests. Publication itself takes effect immediately and does not wait for the issue approval gate. Global publication affects other projects in this instance.

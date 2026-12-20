# Workflow templates v2

In a local profile open **Superagent → Workflows** (工作流). In multi-project mode select the project first. The editor accepts YAML documents separated by `---`, a JSON object or an array. The YAML and JSON buttons load a normalized copy of a revision. Save any draft before loading another revision or switching projects.

1. Start with **Inheritance example**, or paste the bundle below. **Validate** checks references, dependency cycles, role access, input and output types, and managed skill availability.
2. Choose **Simulate** to inspect batches, approval points, versions, sample inputs and outputs. This creates no issues, runs, tickets or commits and makes no model calls.
3. Choose **Project** or **Global**, then **Publish revision**. Global revisions are shared by projects in this multi-project instance. Single-project profiles keep both scopes in their own database. Each publication appends revisions atomically. Reopen an older revision and publish it again to restore its content.
4. Open **Issues → an issue → Smart workflow**, select the new template, then **Preview execution plan**. This saves a run and reserves the issue. Inspect the plan and skill versions, then approve or cancel. Every dynamic graph requires separate approval.
5. Follow progress and inspect results in the issue. Existing [v1 plans, pause, retry, cancellation, delivery and recovery](local-issues.md#smart-workflows) remain available. Keep the same profile and repository. Back up the project databases, multi-project registry, managed skill store and Git refs together.

## Example bundle

This project reuses the built-in design module. A reviewer reads its output through a typed module input and returns an additional risk classification. After approval a planner may request up to four implementation tasks under `src` or `tests`. The final review waits for the whole graph.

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
kind: Contract
id: risk
base: analysis.v1
fields: {level: string, sensitive: boolean}
---
apiVersion: 2
kind: Module
id: assess
inputs: {spec: analysis.v1}
output: classify
steps:
  - id: classify
    type: agent
    role: assessor
    input: {design: {from: $input.spec, contract: analysis.v1}}
    output: risk
    acceptance: [Explain the risks and proposed tests]
---
apiVersion: 2
kind: Workflow
id: checked-feature
parallelism: 2
roles: {assessor: risk-reviewer}
modules: {assessment: assess}
steps:
  - {id: spec, type: module, uses: builtin:design@1}
  - id: risks
    type: module
    uses: assessment
    input: {spec: {from: spec, contract: analysis.v1}}
  - {id: consent, type: approval, dependsOn: [risks]}
  - id: build
    type: task-graph
    role: architect
    dependsOn: [consent]
    input:
      design: {from: spec, contract: analysis.v1}
      assessment: {from: risks, contract: risk}
    allowRoles: [developer]
    maxTasks: 4
    writes: [src, tests]
    instructions: Split implementation and tests into independent units when possible.
  - id: review
    type: agent
    role: reviewer
    dependsOn: [build]
    output: review.v1
    acceptance: [Check implementation and test results against design]
```

Paste this optional JSON into **Simulation fixtures**. Expanded IDs use `--` as the separator. Without a sample for a dynamic step, simulation marks it pending and estimates the remaining static sequence. Batches assume approved gates and successful execution. Runtime queue limits, worker duration and Git conflicts can change actual ordering.

```json
{
  "risks--classify": {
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

## Stage skills

Open **Workflows → Stage skills** to edit project guidance and inspect the effective text. Select a single Role or Module in YAML or JSON to edit its `skills` list with checkboxes. Module skills apply to nested steps and dynamic children in addition to role skills. Each stage is registered once per worker. Bindings publish with the resource. Project guidance has its own history, and declarative plugins have a separate history in Skill Manager. See [stage composition](project-skills.md).

## Inheritance and references

Paste this JSON after publishing the example to the project. It inserts an approval after review.

```json
{
  "apiVersion": 2, "kind": "Workflow", "id": "release",
  "extends": "project:checked-feature@1", "parallelism": 1,
  "patches": [{"op":"after","target":"review","step":{"type":"approval","id":"delivery"}}]
}
```

- A bare ID resolves by kind in project, global, then built-in scope. A scope prefix restricts lookup. Use `global:base@2` to select a specific revision. Floating references inside pinned resources still resolve at launch. The preview freezes the compiled plan, roles, contracts, project stage skills and managed skill revisions for that run. Global publication excludes project resources. Verify the effective version with **Simulate revision** in each target project.
- Workflow children inherit steps, parallelism and role/module bindings. Supplied steps replace the entire list. Binding maps merge by alias. Ordered patches operate on the resulting top-level steps. Use `before`, `after`, `replace` with the same target ID, or `disable` without a step. Patches cannot remove an approval or leave a typed input without its producer.
- Steps run according to dependencies. Named input links add dependencies automatically. A module exports one named agent result through `output`. Its dependents also wait for all module exits. Use `dependsOn` for gates and graph joins. Workers receive the issue, named inputs, direct dependency results, current base and expected output via the workflow ticket.
- The three [base contracts](local-issues.md#smart-workflows) are `analysis.v1`, `review.v1` and `code.v1`. Custom contracts add required fields under `data` with types `string`, `strings` (array), `number` or `boolean`. Only code steps use write roles and require repository-relative write paths. A literal `*` covers the whole repository. Review verdict `changes_requested` blocks completion.
- Roles may specify a model, project stage `skills`, and [Skill Manager](../packages/dsh-skill-manager/README.md) bindings under `managed`. Copy a skill name or ID from the current project and optionally pin its numeric `revision`. Missing or disabled required skills prevent launch. An optional missing skill produces a warning. Managed skills must allow model invocation. Only trusted skill content should be enabled.
- IDs start with a lowercase letter, use lowercase letters, digits and single hyphens, and allow up to 40 characters. The compiler accepts up to 64 resources per submission, 12 inheritance levels, 8 nested modules, 64 static nodes and 128 nodes including potential dynamic tasks. Each graph allows 1–16 tasks. Both proposed and edited graphs must stay within the permitted roles and paths. Concurrent writes to overlapping paths are serialized. The normal project and global scheduler limits still apply.

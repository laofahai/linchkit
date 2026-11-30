# Runtime v2 development

AI agents are primary developers. Every framework capability must have discoverable contracts, explicit boundaries, inspectable outcomes and a supported verification path. Read the root project rules, then the relevant section of `../docs/design/runtime-platform-foundation.md`. Use GitHub issues for execution scope and the design documents for architectural constraints.

## Entry points

| Need | Start here |
|---|---|
| Build an application | `sdk.ts`, `templates/`, `scaffold.ts` |
| Understand the effective installed model | `installed.ts`, `module-composition.ts`, `pack-contract.ts` |
| Inspect action schemas and results | `core.ts`, `cli.ts`, `adapters/`, `channel-client.ts` |
| Native entities, state and access | `entities.ts`, `entity-workflow.ts`, `record-policy.ts`, `record-state.ts` |
| Persisted workflows and recovery | `flows/definition.ts`, `flows/engine.ts`, `flows/store.ts` |
| Host permissions and uncertain writes | `connectors/`, `host-attempt-receipt.ts` |
| Release admission and activation | `hosted-application.ts`, `releases/activation.ts`, `activate.ts` |
| Storage contracts and upgrades | `storage/`, `pack-upgrade.ts`, `upgrade.ts` |
| Web UI | `frontend/`, `../addons/adapter-ui/cap-adapter-ui/ui-kit/` |
| Runtime operation by an authorized agent | `agent-skills/linchkit-runtime/SKILL.md` |

Search symbols before opening a whole subsystem. Use `sdk.ts` for application-facing types and composition; keep runtime internals private. The runtime skill describes operating an installed app; this file describes developing it.

## Develop and verify

Run commands from the repository root. Bun and a running Docker daemon are prerequisites.

```sh
bun run app:new ./my-app workflow
bun run app:dev ./my-app
bun run v2:verify
```

`app:dev` manages a persistent database for the selected application directory. Keep that data unless the user requests removal. `v2:verify` owns disposable test infrastructure, supplies fixture configuration and cleans its resources; no manual test environment variables are required. It runs checks, database tests, the frontend build and process recovery probes. Inspect its structured phase results and exit status. For a focused pure test, use `bun test v2/<file>.test.ts`; database tests skipped without a fixture are not database acceptance.

## Contracts to preserve

- Declare business structure once and derive authorized Web, CLI, MCP and API behavior from it. Run business mutations through Actions.
- Apply organization, row, field and host permissions at execution and disclosure boundaries. A hidden UI element is not authorization.
- Read `storage/README.md` before schema or release work. Compatible application edits, required-field backfills and immutable release activation have distinct preconditions.
- `FlowDefinition.contractVersion` is an explicit semantic compatibility promise. Bump it when action implementation or business rules become incompatible. Structural changes still invalidate stored runs; host-writing flows remain pack-version bound. Existing runs without the token retain their original boundary.
- Preserve absent-versus-null state semantics: only an absent native workflow state defaults to its declared initial value. Reads, queues and mutations share `record-state.ts`.
- Keep stable machine-readable errors and outcomes. Unknown host outcomes require receipt verification before retry; preserve the original request key.

Own every temporary file, test row, container and process you create. Clean disposable resources promptly on success, failure and interruption. Keep only intentional source, tests and user-facing guidance; preserve other tasks' artifacts and user data. Avoid ad hoc progress reports and output dumps in the repository.

# Application development

AI agents are primary developers. Keep the application understandable through explicit business declarations, typed contracts and reproducible verification.

Runtime checkout: `{{runtimeRoot}}`
Public SDK: [sdk.ts]({{runtimeRoot}}/v2/sdk.ts)
Runtime development map: [AGENTS.md]({{runtimeRoot}}/v2/AGENTS.md)
Storage and release guide: [README.md]({{runtimeRoot}}/v2/storage/README.md)

## Start here

- `pack.ts` exports `createPack` and owns this application's entities, actions, rules, states and flows. Inspect it before adding behavior.
- Use SDK contracts and declared model composition. The same authorized model drives Web, CLI, MCP and API.
- Run business writes through Actions. Preserve organization, row, field and host permissions in every entry point.

Run from the runtime checkout:

```sh
bun run app:dev {{appArgument}}
bun run v2:verify
```

The development command manages this application's database. The verification command owns disposable fixture infrastructure, injects test configuration and cleans it. Prerequisites are Bun and a running Docker daemon. Inspect phase outcomes and exit codes; skipped integration tests do not prove database behavior.

For an authorized connection, discover the live model using CLI `list` and `--schema <action>` or the MCP catalog. Invoke the declared input and inspect structured results. Read current record state before retrying a conflict. Preserve request keys and verify receipts before retrying uncertain host writes. Keep credentials in the client's configured credential mechanism.

Version semantic changes explicitly. A flow's optional `contractVersion` promises compatibility of its action behavior across pack releases; update it when that promise changes. Hosted release activation and schema backfills require the explicit procedures in the runtime guide.

Own the lifecycle of temporary files, test data, containers and processes you create. Clean disposable resources promptly, including failures and interruptions. Keep the application's persistent development data and other tasks' work intact.

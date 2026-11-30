# Runtime database

AI agents are primary developers of the framework and its applications. Start with [the runtime development map](../AGENTS.md) for public contracts and module boundaries. New applications receive an `AGENTS.md` next to `pack.ts`; existing application instructions are preserved.

## Verify the runtime

From the repository root, run:

```sh
bun run v2:verify
```

With Bun, installed repository dependencies and a running Docker daemon, this command prepares two independent disposable PostgreSQL services with separate loopback ports for the runtime and simulated host, supplies test configuration, runs runtime checks, database tests, the web build and three process-recovery probes. Test connection variables do not need manual setup. It emits JSON phase outcomes and a final result, exits nonzero on failure, and removes its owned containers and databases on success, failure or interruption. Run `bun run v2:verify --help` for prerequisites, phases and exit codes.

The application development database below is persistent user work. Verification uses a separate container and preserves existing applications and services. Developers own the lifecycle of their disposable files, test rows, containers and processes throughout normal development.

Local Compose starts PostgreSQL on its private network, applies the generated Drizzle migrations, and waits for the web service. Set a distinct project name and HTTP port when running multiple stacks.

```sh
docker compose --env-file /dev/null -f v2/compose.yaml -p linchkit-v2 up -d --build --wait
```

The Docker build uses the repository root as its build context so it can compile the workbench with the shared component library. For a direct build from the root, run `docker build -f v2/Dockerfile .`.

Use `docker-compose` if the Compose plugin is installed as a standalone executable. Compose publishes the web port on loopback. `LINCHKIT_HTTP_PORT` overrides port 3184 and `LINCHKIT_PUBLIC_ORIGIN` sets the browser origin when using a reverse proxy. `LINCHKIT_DB_PASSWORD` accepts a URL-safe value for the isolated stack.

`LINCHKIT_RELEASE_REVISION` sets the revision baked into a newly built image. Give each immutable release its own trusted revision and use the same revision and application definition on every replica. The runtime derives a shared model generation from the revision and installed pack identity. A change in release revision invalidates actions prepared against the previous generation. Requests already accepted by an earlier replica retain its snapshot. The default `dev` revision keeps the pack-version fallback. A rolling deployment still needs to drain or route old replicas according to the deployment plan.

### Coordinate immutable code releases

A deployment may enable `LINCHKIT_RELEASE_COORDINATION=true` with an installed pack module, an explicit namespace and an immutable release revision. Hot reload and the `dev` revision are incompatible with this mode. Configuration belongs to the deployment; the local development and verification commands manage their own defaults.

Starting a coordinated replica registers a candidate and leaves the active generation unchanged. The first candidate initializes an absent model contract, but still requires explicit activation. Later candidates must match the admitted persisted model and pack version exactly, including fields, rules and module composition. A different code revision can be prepared without changing the active model. A schema or pack-version change returns `release_schema_changed`; drain the existing deployment and use the supported model admission or schema-upgrade procedure before preparing that release. This slice does not coordinate schema migration or worker deployment.

With the deployment's operator database connection configured, inspect the exact namespace and activate a prepared generation:

```sh
bun v2/activate.ts status <namespace>
bun v2/activate.ts activate <namespace> <generation> --from none
bun v2/activate.ts activate <namespace> <next-generation> --from <active-generation>
```

Use `--from none` only for the first activation. Take generation values from the structured status output or the candidate's `/readyz` response. The compare-and-swap operation rejects an unexpected active generation and unknown or superseded candidates. Repeating an already successful activation is idempotent. `--help` describes the contract without opening a database connection. Success and failure outputs are JSON; failures exit nonzero and expose stable error codes without connection credentials.

Same-generation replicas become ready together. Standby and retired replicas return 503 for new application requests; `/healthz` remains available. An already admitted request retains its handler and can finish. Database admission failures fail closed. Configure deployment routing to honor `/readyz`; the activation command does not operate a load balancer, replicate MCP session state or replace workers. A native schema backfill retains its separate writer fence and operator-draining requirements.

## Install and use an application

Bootstrap a user by piping one JSON object to the running web service. Supply `organization`, `username`, `password`, and the list of allowed action names in `grants`. Passwords are read from standard input.

```sh
docker compose --env-file /dev/null -f v2/compose.yaml -p linchkit-v2 exec -T web bun v2/admin.ts
```

The default example uses organization `local` for the bundled shipment fixtures. Open `http://127.0.0.1:3184`, sign in, then open the account page at `/account` to choose allowed actions. Run CLI with `LINCHKIT_URL` and the resulting `LINCHKIT_TOKEN`. Configure the same environment in a stdio MCP client running `bun /path/to/linchkit/v2/mcp.ts`. Revocation takes effect on the next request.

See the [Web, CLI and MCP design](../../docs/design/runtime-surfaces.md) for generated navigation, action discovery and script usage.

Choose the starting point according to who owns the records. Run the corresponding command from the repository root.

| Starting point | Create the project | Actions to grant |
|---|---|---|
| New application with its own material register | `bun v2/scaffold.ts ./my-materials native` | `create_material`, `read_material` |
| Existing application with contact categories | `bun v2/scaffold.ts ./my-categories host` | `read_category` |
| Extend a host with locally owned category notes | `bun v2/scaffold.ts ./my-category-notes extension` | `read_category`, `create_category_note`, `read_category_note` |
| A receiving app with native approvals and Odoo supplier channels | `bun v2/scaffold.ts ./my-receiving receiving` | Warehouse staff create and submit. Supervisors approve and reject. Configure a principal-aware host reader for `read_category`. |
| A native approval workflow | `bun v2/scaffold.ts ./my-workflow workflow` | Operators create and submit, reviewers approve, both can read |
| A custom action implemented in TypeScript | `bun v2/scaffold.ts ./my-action` | `calculate_order_total` |

Each command creates a standalone `pack.ts` and refuses to overwrite an existing pack. For the native example shipped in the image, set `LINCHKIT_PACK_MODULE=/app/v2/templates/native.ts` before starting Compose. For a generated project, mount your edited `pack.ts` as described below. A native entity owns its records. The runtime stores their declared scalar fields in PostgreSQL and returns a generated ID on create. Pass the same optional `request_key` when retrying the same creation. A changed payload for that key is a conflict. Keep the namespace and entity name stable when adding optional fields so old records remain accessible.

For the host example shipped in the image, set `LINCHKIT_PACK_MODULE=/app/v2/templates/host.ts`. Select a host provider in the web process. With the built-in Odoo connector, configure the connection settings below and set `LINCHKIT_ODOO_MODEL=res.partner.category` and `LINCHKIT_ODOO_FIELDS=name`. The pack maps the host's `name` to its own `label`. The generated read action projects the permitted fields from the live host on each invocation. The host remains responsible for changes. The extension template installs both kinds of entity together. Its category notes live in the framework database and carry the numeric category ID as a reference. That field is an ordinary integer. Enforcing that a referenced host category exists requires a separate business rule.

Use the web login or a delegated credential for the selected application. With `LINCHKIT_URL` and `LINCHKIT_TOKEN` set, inspect the available actions and invoke them with the CLI:

```sh
bun v2/cli.ts list
bun v2/cli.ts create_material --label Steel --quantity 12 --request_key intake-001
bun v2/cli.ts read_material --id <id-returned-by-create>
bun v2/cli.ts read_category --id <existing-host-record-id>
```

The first two material actions apply to the native project and the category action to the connected project. The web form and MCP tool catalog are generated from the same installed definitions.

### Compose an application with an extension

Run the [material register example](../examples/module-extension/pack.ts) with the [quality module](../examples/module-extension/quality.ts) from the repository root.

```sh
bun run app:dev ./v2/examples/module-extension
```

Sign in with the local developer credentials printed by `app:dev`. Open **应用定义** and expand **模块组成** to see the installed versions and declaration sources. Create a material with a positive quantity and a quality lot, then open its record to see the **质检** panel. A principal granted `read_material` can read material records. The separate `quality.inspect` grant controls access to the quality lot and can be included in an Agent delegation when the granting user holds it.

Export `createPack` from a trusted app entry and call `composePack(base, modules)` from the SDK. Each `PackModule` declares a version, dependency ranges and its own contributions. The base ID is its namespace when present. Extensions can add native fields and access grants, numeric record rules, record detail panels, models or operations. Cross-module references outside the base require an explicit dependency. The runtime resolves dependencies, validates the effective declarations and then activates the model. Changing a local imported module can activate a compatible candidate without restarting Web. Invalid candidates keep the prior model in service. An administrator can also inspect the active composition at `GET /api/model/composition`.

Removing a module from the application composition retires its eligible optional native fields. The effective model hides those fields and drops the removed declarations. PostgreSQL retains the stored values and original field ownership. Reinstalling the same module with compatible field and access definitions reveals the stored values to authorized callers. Removing a native model, a required field or a field without recorded module ownership needs a separate data migration. Keep a backup before release changes.

Native policies support tenant-wide, principal-owned or grant-scoped row access, plus field read and write grants. Stored flows can invoke compiler-generated native mutations governed by row policy alone. Protected native outputs cannot feed later steps and protected reads cannot serve as flow verifiers. Field read and write projections, host relations on the protected entity, workflow reminders and built-in native workflow investigations remain outside this contract. Changes to existing field policies, row scope or durable schema require a separate migration path. For immutable releases, publish a new application version when a change affects its workflow or host action contract.

Set `LINCHKIT_PACK_MODULE` to the absolute path of a trusted operator-installed module. The scaffold exports `createPack`. A pack exposes its versioned actions and schemas to all three channels. Mount the module read-only in deployments. Use an immutable module path for each release, keep the previous artifact available, and recreate the web process to switch versions. Pending jobs and decisions stay in PostgreSQL.

### Subscribe to native record events

An application or module can declare `subscribers` for a named native entity. A subscriber has an `id`, a `version`, and an async `handle(event, signal)`. Native creates, edits and state changes write the event and its subscriber deliveries in the same transaction as the business record. A retried request that returns an existing record does not publish a second create. Delivery events carry record and delivery identifiers, event kind and organization scope. Handlers receive the envelope without business field values.

For development, start the app with `--worker`. For Compose, set `LINCHKIT_EVENT_PACK_MODULE` on the worker to the absolute path of the trusted application entry and mount its files if they are outside the image. In mixed applications the worker also requires the matching host provider configuration to load the full application definition. Keep the matching handler version available to drain pending deliveries when changing or removing a subscriber. Updated worker code takes effect when that worker starts with the updated pack. Delivery is at least once. Deduplicate external side effects with `event.deliveryId` and respect the cancellation signal. Pending deliveries survive worker restart, and attempts that exceed the retry budget are recorded as failed.

### Replay a failed native event

With `DATABASE_URL` set to the intended database, list failed deliveries for one organization and application. Pass the returned `nextCursor` as `--after` for the next page. Use the failed item's `deliveryId` and `attempts` to grant one additional attempt.

```sh
bun --no-env-file v2/events/admin.ts list-failed --scope <organization> --namespace <application>
bun --no-env-file v2/events/admin.ts replay --scope <organization> --namespace <application> \
  --delivery-id <delivery-uuid> --attempts <failed-attempt-count>
```

The requeue keeps the original delivery identifier and the handler version. Workers with that version consume it. A repeated request with the same attempt count, a different scope, or a completed delivery cannot create another attempt.

## Inspect the installed application

Open `/` for the work list, or `/definition` for the fields, storage ownership and channel mappings available to the signed-in actor. Native entity lists are organization-scoped and paginated; host entities use their mapped record lookup.

Users with the `investigate` grant can open `/investigations` to inspect recent jobs and draft a change against evidence in a completed finding. A submission identifies its host, organization or framework target, baseline revision, exact change and expected effect. Grant `review_host_proposal`, `review_organization_proposal` or `review_linchkit_proposal` to the human responsible for that target, together with `investigate` for the review UI. A decision records an approval or rejection. For organization configuration, an installed pack can publish bounded integer resources. In the proposal form choose the named configuration and a new value. The proposal binds the resource, exact old and new integers, and baseline revision. After approval a session with both `investigate` and `apply_organization_configuration` can apply this change and see the durable receipt and current value. Concurrent or stale changes are rejected. Free-text proposals, data edits and code releases require separate executors.

The workflow template declares `approval_reminder_hours`. Zero disables reminders. Opening the work list reads the active organization setting and shows accessible material records that have been pending for at least the configured number of hours. Each reminder has a stable ID for the current state episode. Leaving the state removes it. Records created before the state-entry clock was installed must enter a newly recorded state before they can qualify. Delivery here is on demand in the work list. Independent business impact measurement still requires post-change observations.

## Connect infrastructure

- Configure an Odoo 18 model with `LINCHKIT_ODOO_URL`, `LINCHKIT_ODOO_ORGANIZATION`, `LINCHKIT_ODOO_DATABASE`, `LINCHKIT_ODOO_USERNAME`, `LINCHKIT_ODOO_API_KEY`, `LINCHKIT_ODOO_MODEL`, and comma-separated `LINCHKIT_ODOO_FIELDS`. Members with `host_read` in the configured organization can use `GET /api/host/model` and `GET /api/host/records/:id`. Use an account restricted by the host's record rules.
- To use the LuYun shipment pack, set `LINCHKIT_PACK_MODULE=/app/v2/packs/luyun-transport.ts` in Compose. Provide the same Odoo connection and organization settings. The pack declares its model and field projection. Keep `LINCHKIT_ODOO_MODEL` and `LINCHKIT_ODOO_FIELDS` unset when using only the pack. Grant `check_dispatch_readiness` and `read_dispatch_status` to authorized users. Web, CLI, and MCP take the numeric Odoo shipment record ID. These actions read capacity requirements and observed shipment status using the configured read-only Odoo account. Confirm dispatch in the Odoo interface as the authorized business user.
- The background worker can use a mounted JSON observation file or a scoped read-only OpenObserve connector. Set `LINCHKIT_AI_MODEL` with the operator-managed `OPENAI_API_KEY`. OpenObserve uses `LINCHKIT_OPENOBSERVE_SOURCE` and `LINCHKIT_OPENOBSERVE_AUTHORIZATION`. The `LINCHKIT_WORKER_FIXTURE=true` setting is for isolated acceptance. A session admin with the `investigate` grant can submit a bounded investigation at `POST /api/jobs`.
- Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to export traces from the API and background worker. In a reverse-proxy deployment preserve the public Host and configure the canonical HTTPS origin with `LINCHKIT_PUBLIC_ORIGIN`. Apply sign-in rate limits at the ingress and provide a unique database credential.
- Set `GITHUB_RELEASE_REPOSITORY`, `GITHUB_RELEASE_WORKFLOW_ID`, and `GITHUB_RELEASE_ORGANIZATION` for release receipts. Private repositories require a read-only `GITHUB_RELEASE_TOKEN`. Build the image with `LINCHKIT_RELEASE_REVISION` set to the Git SHA. A signed-in admin with `verify_release` can submit the run ID as `{ "run": "123" }` at `POST /api/releases/verify`. Verification checks the requested build run and the running revision. A stored receipt is reusable only when its application version matches the running pack.

## Mount application files

Use a Compose override to mount a trusted local industry pack or an approved observations file. Replace the example host paths with your absolute paths.

```yaml
services:
  web:
    environment:
      LINCHKIT_PACK_MODULE: /opt/linchkit/pack.ts
    volumes:
      - /absolute/path/to/app-directory:/opt/linchkit:ro
  worker:
    environment:
      LINCHKIT_OBSERVATIONS_FILE: /opt/linchkit/observations.json
    volumes:
      - /absolute/path/to/observations.json:/opt/linchkit/observations.json:ro
```

Add `-f /absolute/path/to/compose.override.yaml` after `-f v2/compose.yaml` in the start command. Keep any local module imports together in a read-only directory mount.

### Apply compatible model edits while the web server is running

`bun run app:dev <directory>` watches the industry's `pack.ts` and its statically imported local dependencies. Saving a compatible addition such as an optional field activates a new model for subsequent requests on the same listening server. The workbench detects the change in the existing browser tab. Open forms retain their input and stale submissions receive a conflict. CLI users can invoke help again, and connected MCP clients can refresh their tools upon receiving a list-change notification. Existing grants still apply.

For a hosted web deployment using a trusted mounted pack, set `LINCHKIT_PACK_HOT_RELOAD=true` and `LINCHKIT_PACK_MODULE` to its entry path. Mount the whole application directory so atomic saves from the host and edits to imported files are visible in the container. Keep immutable Git build verification in its release deployment. An invalid module or incompatible native schema edit keeps the last active version serving. Changing a persisted field type, deleting a field, or requiring one that historical records may lack needs an explicit migration. Native packs store their last accepted field and workflow contract in PostgreSQL. Activation on restart and hot reload both compare against this baseline under a per-namespace lock. First adoption also checks existing rows and recorded creation values. Attributes absent from both cannot be reconstructed. This watcher governs a single web process. Deployments with several replicas need a coordinated release. Worker extensions and host provider modules have their own lifecycle.

### Connect a third-party host

Mount a trusted module in the web service and set `LINCHKIT_HOST_MODULE` to its absolute path. Export a `createHostProvider()` factory returning an organization `scope` and a `reader`. The reader implements `describe()` for field metadata and `read(id)` for an authorized record or `null`. The generic host API checks both the organization and the `host_read` grant. A trusted industry pack can call `environment.hostFor(actor.scope)` inside its own authorized actions to use that same configured connection. The host adapter is responsible for enforcing its upstream identity and record access. The current reader supports one organization and numeric record IDs per configured host.

A host provider can also expose an `actions` map. The industry pack uses `createHostRecordAction` to bind a visible operation to one of those actions. A binding can declare which entity it belongs to and a field condition for showing the action on the record page. The host decides whether the caller can execute it. The Odoo adapter resolves the authenticated principal to host credentials, calls a configured single-record business method, then reads the expected field with the same credentials. Loss of confirmation returns an unverified outcome. Check the host before retrying.

For an asynchronous action, provide an entry in `correlatedActions` and bind it with `createCorrelatedHostRecordAction` from the SDK. The entry declares a stable `namespace` unique to the installation and upstream authorization boundary. Share that value across replicas and restores. Implement `submit(actor, { id, dispatchKey })` with durable host deduplication and `status(actor, { id, dispatchKey })` with a read authorized as the current actor. Confirmation or definitive rejection echoes the exact key and record ID. Confirmation also includes evidence. A missing upstream record, lost response, or mismatched echo leaves the original attempt unresolved. Only `submit` can report a proven pre-dispatch failure. The [two-database example](../../spikes/rewrite-validation/runtime/async-host-flow-crash.ts) shows a temporary HTTP host and multiple runtime processes resuming one dispatch.

Installed host actions require a `request_key` of 1–90 ASCII letters, digits, underscores or hyphens. The runtime rejects a missing key before dispatch. The workbench generates a key when opening a host action on a record. Supply the same key to check or redeliver the same operation after a response is lost. The runtime records the key before calling the host and fences it by organization, namespace, principal and action. The original invoking identity can retrieve the historical result after a restart. A different delegated identity for the same principal cannot retrieve the receipt or redispatch that key. A changed input or model version with the same key is a conflict. Pending and unverified results retain the original intent and block redelivery. When the connector confirms no write was dispatched, the receipt remains readable as `not_dispatched`. An explicit retry with the original identity, key, input and version can atomically reclaim it once. Older releases removed these receipts, so deleted historical receipts cannot be reconstructed.

Read a saved attempt from the workbench's host action form, with `linchkit --receipt <action> <request_key>`, or using the MCP resource template `linchkit://app/host-attempts/{operation}/{requestKey}`. The workbench retains and locks the original key for a pending write when the user reopens the same record and action in the same browser tab, including after a refresh. The user can close this local review after confirming the original outcome at the host. Receipt lookup reads local history with the original invoking identity's current action grant. To verify an unresolved correlated request, advance its workflow with its current revision, or invoke the direct action again with its original identity, key and exact inputs. When the attempt already exists and is pending or unverified, this call queries host status without dispatching a write.

Run the archive example with the local Odoo 18 image, PostgreSQL and Chrome. It uses disposable synthetic customer categories and separate Odoo identities for the reader and editor. To leave the verified web app running, use `--write-serve` instead of `--write`.

```sh
bash spikes/rewrite-validation/odoo/run_live_channels.sh --write
```

[Industry pack](../../spikes/rewrite-validation/odoo/archive_pack.ts) · [Deployment bindings](../../spikes/rewrite-validation/odoo/archive_provider.ts)

### Install a worker integration

Mount a trusted TypeScript module in the worker container and set `LINCHKIT_INVESTIGATION_MODULE` to its absolute path. Export a function named `createInvestigationProviders` returning the SDK type `InvestigationProviders`. Its optional `sources` map assigns a unique name to each evidence reader. Its optional `agent` supplies the analysis implementation. A reader receives the organization, time window, result limit and abort signal. The worker validates evidence dates, unique IDs and the references returned by the agent before saving a result.

The worker passes an `InvestigationEnvironment` to the provider factory. Its `nativeWorkflowSource` helper reads state episodes from the worker's database using the organization, pack namespace, entity and comparison fields supplied by the integration. Observations contain the state, timestamps and which selected fields changed. Record links are retained for the reviewer. Existing zero-argument provider factories continue to work.

For the receiving pack, configure the worker with the settings below and a model and credential (or a custom agent). The schedule closes a window every 15 minutes and reviews at most 100 observations. The source checks the named organization on every read. Use the organization of the installed receiving application.

```sh
export LINCHKIT_INVESTIGATION_MODULE=/app/v2/templates/receiving-observations.ts
export LINCHKIT_INVESTIGATION_ORGANIZATION=warehouse
export LINCHKIT_INVESTIGATION_SCHEDULES='[{"name":"receiving-review","organization":"warehouse","source":"receiving-records","intervalMinutes":15,"limit":100,"question":"Review this window for recurring changes that warrant investigation. Cite the records and identify what remains uncertain."}]'
```

Sources and agents can be installed independently. Select a named source in the investigation request or schedule. A custom agent can consume the built-in OpenObserve reader, and the built-in AI SDK agent can consume a custom reader. A custom agent supplies its own model configuration. Restart the worker to activate the module. Installed code runs with the worker's privileges.

## Run a declared flow

A flow may declare `contractVersion: "receiving-v1"` to promise that its action semantics remain compatible across application pack releases. Without this token, stored runs remain bound to the pack version. The token permits compatible native and custom flows to continue the same persisted run without replaying committed steps. Current grants, row policies, input/output schemas and native writer fences still apply. Structural contract changes invalidate continuation even when the token is unchanged.

The author must change the token when action implementations or business rules become semantically incompatible; the runtime cannot infer compatibility from function bodies. Adding the token does not migrate earlier runs that lacked it. Host-writing flows, including host compensation steps, retain the pack-version fence because host request fingerprints depend on that version. Check original receipts rather than starting a replacement write when the host outcome is uncertain.

An installed pack can declare a sequential flow using the SDK's `FlowDefinition`. It names two to twenty existing actions, their input bindings and any compensation. A declared verifier invokes a registered read-only action and checks its result before advancing. The isolated [Odoo archive pack](../../spikes/rewrite-validation/odoo/archive_pack.ts) composes native and Odoo actions through this contract.

An input can bind a fixed value, an initial argument via `{ from: "field" }`, or a required scalar output via `{ fromStep: "create_record", field: "id" }`. Give the source step an explicit `id` and declare the output field in its action schema. Forward steps may reference earlier steps. A compensation can also reference the original step it reverses. The runtime persists only referenced fields and resolves them under the caller's current grants. The public flow receipt omits these captured values.

To use a protected native record in a mixed flow, declare a generated native mutation with a row-only policy. Give the host action its own authorized inputs. Put the native step before the host step when row access must gate host dispatch. The native operation evaluates ownership or row grants under the current invocation before changing the record. Protected native outputs remain unavailable as downstream bindings. The flow signature records the protected row policy.

The model exposes `start_flow_<name>`, `advance_flow_<name>` and `read_flow_<name>` through Web, CLI and MCP. The caller needs the flow controls and underlying actions, including declared reads and compensations. Start saves the intent with a caller-provided `request_key`. Each advance accepts that key and the current flow `revision`. A replay with an older revision returns the latest snapshot. The workbench explains the current step and supplies the revision when the operator confirms it.

The run belongs to the original principal. A human session with `takeover_flow_<name>` may inspect a run started by its own delegated Agent and take over at a confirmed step boundary. Takeover checks the current revision and grants for advancement, the next action, and its declared verification. It records the assignment without executing the business action. In-flight and unknown steps retain their original execution identity pending confirmation. If the current step was recorded as not dispatched, the ownership transaction closes the original host request key before the new owner can use a fresh key. If the retry already finished, the transaction accepts a verified receipt only when it matches the original identity, operation, binding version, and exact inputs. A separate declared verifier still runs as a read under the new owner. Pending and ambiguous receipts keep ownership with the original executor. The underlying host receipt remains scoped to the original invoking identity.

Checking a host step can seal its original key if PostgreSQL confirms no attempt reserved it. The signature and next attempt number are saved in the same transaction. A permitted human may use the same boundary to take over their delegated run without the original Agent credential. A separate confirmation then dispatches under the new key. A claimed request waits for its exact operation and input fingerprint. State-only recovery after the attempt finishes can enable the next step without granting compensation rights. Runtimes predating the recovery signature require a newer deployment to continue recovered runs. A changed definition stops an unfinished run and preserves historical terminal results. Publish a new pack version for action implementation changes. The [host replica verification script](../../spikes/rewrite-validation/runtime/flow-replicas.ts) exercises concurrent advancement, `SIGKILL` and resumption of a paused process on one PostgreSQL database.

Compiler-generated creates, edits, and transitions commit the record change, flow revision, and receipt together. A linked operation resolves the host relation under the current actor before the transaction. The transaction locks and checks the native snapshot used in preparation. A concurrent change to that snapshot leaves the flow revision unchanged. Declared verification runs after commit. New linked runs require a runtime that supports the linked atomic signature. Drain old writers before resuming previously started runs during an upgrade. A dispatching receipt from the old implementation without completion evidence still requires intervention. Run the [native process fault test](../../spikes/rewrite-validation/runtime/native-flow-crash.ts) against a disposable PostgreSQL database using `LINCHKIT_V2_TEST_DATABASE_URL`.

When calling a native create directly, retry under the same user or Agent delegation with the same `request_key` and original inputs. New keys are scoped to the invoking identity. Flow actions retain their derived request keys and record IDs. A previously used legacy key can return its existing record to a caller with the entity read grant, access to the submitted host relations, and matching known creation values. Other uses of the legacy key return a conflict. Drain older create writers before taking traffic on the new version to prevent concurrent use of the old and new key formats.

Compensation actions enforce their own business preconditions. For a mutable native record, bind the original action's returned revision to a compensation that checks it atomically. State-only recovery requires any selected outputs to come from action evidence. For a correlated host action, the host must first confirm the exact request before the workflow evaluates an additional postcondition. Each operator advance runs at most one business action.

## Schema changes

Generate migrations from the v2 schema definitions and review the generated SQL before applying it to a test database. Run from `v2/` with the repository dependencies installed.

```sh
bun ../node_modules/drizzle-kit/bin.cjs generate --config storage/drizzle.config.ts --name describe_change
```

Run `bun v2/storage/migrate.ts` from the repository root with `DATABASE_URL` set to apply pending migrations directly. The migrator takes a PostgreSQL advisory lock for the duration of the migration. It verifies the applied migration hashes against the packaged SQL. The web service and worker check this history at startup, and the readiness probe returns 503 for pending or inconsistent history. Workers only claim investigation jobs for installed evidence readers, so an incompatible worker leaves the job available without consuming an attempt.

### Backfill a required application field

For an existing native entity, a coordinated release can add a required scalar field or make an optional scalar required. Give the candidate a new app version, back up the database, and drain writers running code that predates the cutover fence. Drain custom jobs that write outside the native runtime as well. Normal startup and hot activation reject the breaking schema edit. Supply one validated literal per newly required field and the currently admitted version. Use the same trusted host settings as the candidate when it includes host models.

```sh
printf '%s\n' '[{"entity":"material","field":"location","value":"unassigned"}]' |
  bun --no-env-file v2/upgrade.ts /absolute/path/to/pack.ts --from 1.0.0
```

Set `DATABASE_URL` to the intended database with current runtime migrations. The operation validates historical rows, preserves previously recorded values and creation evidence, fills missing values, and commits the candidate contract in the same transaction. A failed attempt leaves both the records and admitted contract intact. The same successful request can be repeated safely. During cutover, a native write already inside the shared version lock can finish before the backfill. A supported replica using the old version returns `model_changed` for subsequent native writes and becomes unready. Direct traffic to the candidate once it starts with the admitted version. This contract covers generated native mutations, including atomic native Flow steps. Deployment routing and external writes are coordinated by the operator.

## Back up and restore

Run from the repository root. Use `LINCHKIT_COMPOSE_PROJECT` to select the Compose project and `LINCHKIT_DB_NAME` to select the database to back up. Save the archive outside the image build context.

```sh
bash v2/storage/backup.sh backup /tmp/linchkit-v2.dump
bash v2/storage/backup.sh restore /tmp/linchkit-v2.dump linchkit_restore
```

Restore creates a fresh database and imports the archive in one transaction. Verify the restored data in isolation before switching traffic. To point this Compose stack at a verified restore, set `LINCHKIT_DB_NAME=linchkit_restore` and rerun `up` using the same project name and volume.

### Start a new local application

From a LinchKit checkout with Bun dependencies and Docker Compose installed, generate an independent industry pack and start its development server.

```sh
bun run app:new ../warehouse workflow
bun run app:dev ../warehouse
```

The first command writes `pack.ts` in the application directory and refuses to overwrite an existing pack. The second starts PostgreSQL, applies migrations, installs that pack, and prints a loopback web URL and development login. Sign in, create a material record, then open its detail page to submit or approve it. CLI and MCP can connect to the printed origin using a delegation issued from the account page.

Web and PostgreSQL choose available loopback ports by default. Add `--port 3199` to request a stable web address. The local development account gets the actions in the pack on first bootstrap. Its existing grants persist across restarts. A native application starts in organization `local`. For an application with a host, set `LINCHKIT_HOST_MODULE` to a trusted absolute module path. The development account is created in the host's organization. The receiving template requires a provider that resolves the authenticated principal for relation reads and searches.

Ctrl+C stops the foreground web server. To stop the database after exiting, run:

```sh
bun run app:dev ../warehouse --stop-db
```

Re-run the start command from the same checkout with the same application directory to restore access. The Compose project and persistent volume are identified by the canonical application directory. Moving the directory selects a different volume.

To run the investigation worker alongside the web server, add `--worker`. The launcher supplies the same isolated database address to both processes. Start an offline scheduled investigation with:

```sh
LINCHKIT_WORKER_FIXTURE=true \
LINCHKIT_INVESTIGATION_SCHEDULES='[{"name":"hourly","organization":"local","intervalMinutes":60,"source":"fixture","question":"Check recurring delays","limit":10}]' \
bun run app:dev ../warehouse --worker
```

Open the printed origin, sign in as `investigator` with the printed local password, and open the investigation page. This example uses synthetic observations and a fixture analyzer. To run your own analysis, replace the fixture setting with your trusted investigation module and set the schedule's source and organization accordingly. With no source or agent configured, the worker runs idle. Ctrl+C shuts down the web server and its worker together.

### Review receiving activity in the workbench

With a locally authenticated Codex CLI, run `LK_RECEIVING_REVIEW=true bun run mvp` to add a one-window investigation to a fresh, isolated receiving walkthrough. It performs six synthetic business transactions through application actions. The investigator receives state, timestamps and field-comparison facts. The workbench links its cited evidence to source records, which enforce the viewer's read grant. Authorized readers can compare eligible native scalar values against the creation snapshot. Sign in as the supervisor of the newly created walkthrough to see the latest finding. Plain `bun run mvp` does not invoke the model.

# Application interfaces in runtime v2

A pack declares entities, fields, actions and transitions. The running application projects that model for a specific identity. Entry points use the action name and its declared input and output schemas. The server checks grants, validates input and enforces transitions on each invocation. A host adapter supplies the external system's view of a record for that identity.

| Interface | Technology and responsibility | What the model generates |
|---|---|---|
| Web for operators | The hosted workbench uses React 19 and Vite with the shared shadcn/ui kit, Tailwind and Lucide. The Bun service serves the build on the same origin as the API. The renderer can load a new model without rebuilding the frontend. | Native record lists, state queues reachable through authorized transitions, detail views, action forms and relation pickers. Remaining actions appear under business tools. URLs preserve queue context when opening and returning from a record. |
| CLI for people and scripts | A Bun executable uses the channel client. The pack scaffold and development commands belong to the developer toolchain. The connected business CLI operates under delegated grants. | `--setup` explains connection setup offline. `list` and `--schema <action>` return machine-readable definitions. The CLI checks action input against the current schema before dispatch. Default execution prints JSON, `--text` prints a report, and `--stdin` accepts one JSON object. Failures return a nonzero exit status. |
| MCP for agents | The MCP SDK serves stdio and authenticated Streamable HTTP at `/mcp`. | Tools retain the action names and schemas. Read `linchkit://app/catalog` for orientation, then the listed entity URI for action details. List tools before invocation. Object outputs are available in `structuredContent`. |

## Connection and change

Sign in and open the account page to select individual actions and issue or revoke a delegated credential. Configure `LINCHKIT_URL` and `LINCHKIT_TOKEN` for the CLI or local stdio MCP. For Streamable HTTP, configure the app's `/mcp` endpoint and send `Authorization: Bearer <credential>` on every request. Use an HTTPS endpoint for a connection across machines. The account page lists the signed-in user’s issued delegations with expiry and revocation history. Review the action list and confirm before revoking a credential.

HTTP MCP sessions belong to a single credential and hosted model instance. Revocation takes effect on the next request. A replacement model or changed grants requires the client to initialize again. Sessions expire after 30 idle minutes. The endpoint returns direct JSON responses and uses process-local session state. A close request during an in-flight action returns a conflict, allowing the original action response to finish before closing the session. It supports manually configured Bearer credentials. OAuth discovery and shared sessions across replicas are future integration work.

Build a standalone CLI for the current platform with `bun run --cwd v2 build:cli` from the repository root. Copy `v2/dist/linchkit` to a local directory and use `./linchkit --setup` for connection instructions. Running the resulting binary requires neither a checkout nor a Bun installation.

The hosted sign-in, workbench, record detail, investigation, application definition and access management screens share a responsive design system. Sign-in preserves permitted record, queue and investigation links across a failed attempt and successful authentication. Navigation is rendered with the available privileges.

The workbench opens on actionable queues and authorized business entry points. Queue membership comes from declared transition states and the current identity's grants. Previews use the same collection and record endpoints as the full views. Record detail keeps the current status and available actions beside the record name. Forms show the before and after states or the fields that will change. The investigation page leads with the finding, then shows the supporting evidence and the specific change awaiting a decision.

The application definition page can search entities by name and actions by their stable identifier. It exposes field constraints, transition definitions and the CLI and MCP bindings available to the current identity. Connection instructions and credential management share the account page. The operator can choose an interface, issue permission for specific actions, and see when each credential expires.

The account page offers the portable `linchkit-runtime/SKILL.md`. Install it in a directory named `linchkit-runtime` in the Agent client's skill location. It guides the Agent through discovering, invoking and verifying actions using an authorized CLI or MCP connection. Each use reads the live catalog. The download contains portable instructions and credentials are managed separately by the client. An original caller can check a host action receipt without resubmitting a write. The workbench opens receipt lookup when it cannot confirm a host action. CLI exposes `--receipt <action> <request_key>` and MCP exposes the `linchkit://app/host-attempts/{operation}/{requestKey}` resource.

An action prepared from a live catalog carries the hot model generation or the published model version as a precondition. The workbench also pins the organization and principal that prepared the form. The server checks these against the current session before invoking the action. Reopen the form with the current account after `identity_changed`, or rediscover the action after `model_changed`. Installed host writes require a `request_key` before dispatch. Generate and retain the key at the caller for recovery. When the host outcome is unknown, check the external record before starting another request.

A team building a bespoke React application can consume the same hosted model and action endpoints. The built-in workbench covers the declared operations above. Custom layouts and industry-specific visualizations require their own frontend implementation.

## Hosted web architecture

The login and workbench share the repository's shadcn/ui components, Radix primitives, Tailwind theme and Lucide icons through `@linchkit/ui-kit`. Vite builds the browser bundle. React renders the sign-in templates during the build, and the server preserves the login destination when it serves them. A running workbench checks the runtime model version and can load a compatible model upgrade.

The hosted application uses one React workspace and the shared shadcn Sidebar. Sign-in and the standalone sample preview also use the default neutral theme from `@linchkit/ui-kit`. The frontend composes shadcn components with Tailwind layout utilities. A missing frontend build returns a deployment error instead of serving a second implementation of the workspace.

| Responsibility | Implementation |
|---|---|
| Navigation | TanStack Router manages deep links, validated filter parameters and return navigation. The existing session and sign-in flow own the authentication redirect. |
| Server state | TanStack Query loads the model, records and investigation data. Scope query keys to the session and model generation. Clear the previous session's data on sign-out or account switch. Refresh affected queries after a successful action. |
| Record lists | TanStack Table projects model fields into columns. Runtime collections continue to own cursor pagination and record visibility. |
| Action forms | React Hook Form manages form state and field errors. A field renderer maps the model description to shared components. The runtime validates each invocation and enforces state transitions and authorization. |

The shared component library is independent of the old API. Reuse its components and theme directly, plus field and table helpers whose inputs are independent of the old model. The legacy AutoForm and AutoList use the old entity model and application hooks. The v2 renderer takes a projected model and authorized action schemas from the current API. That mapping, action invocation and the handling of model versions are the LinchKit-specific frontend code. A model refresh keeps the open editor and its values. An attempt to submit against an older model generation receives a conflict. Closing the editor loads the new model.

Validate the workspace with the native scaffold and the Odoo adapter. Cover sign-in and deep links, queue filters and record navigation, relation lookup, action submission, investigation evidence and delegation. While a form is open, test a model update and verify the draft and stale submission behavior. Also verify a clean container build, keyboard navigation and mobile layout. The React build includes investigation, proposal review, configuration application and follow-up.

### Workbench design acceptance

The first screen gives authorized work the full width and a direct record action. Recent records and investigation history follow it. A read-only role sees its available records without an empty action queue. A design review must open the same real workflow for an operator and an approver at desktop and phone widths. Check whether each user can see what needs action, open the right record, and return to the same queue. Also verify that withdrawing a transition grant removes its queue. Component reuse establishes consistency. Task visibility and completion establish usability.

## Reproduce

From the repository root, run `bun run v2:build-web` before starting a hosted application directly. `bun run app:dev` and the Docker build do this automatically. Run the connected CLI with `bun v2/cli.ts --help` or `bun v2/cli.ts <action> --help`. Run `bun spikes/rewrite-validation/runtime/workspace-navigation.ts` for the browser queue regression. Run `bash spikes/rewrite-validation/odoo/run_live_channels.sh --receiving` for a browser, CLI and MCP workflow backed by disposable Odoo and PostgreSQL instances. Both browser checks require local Chrome.

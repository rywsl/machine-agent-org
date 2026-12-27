---
name: mao-interactive-interface-next
description: Build MAO interactive interfaces as governed Next.js full-stack applications backed by the Interactive Interface Bridge.
version: 0.1.0
---

# Interactive interface development

Use this skill when creating or changing an MAO **interactive interface**
(`interactive_interface`, 中文“交互界面”). An interactive interface is a
user-facing application that aggregates one or more production units and may
expose approved visualisation or control actions. It is an independent domain
object. It is not a production unit, an Operator, or a Machine.

## Required runtime shape

- Use one modular full-stack Next.js application with the App Router.
- Run the application with the repository-approved Bun runtime.
- Deploy the UI, server-side application services, BFF routes and interface
  state access as one process or one pinned container image.
- Use Server Components for initial reads and page-level aggregation.
- Use Client Components only for browser interaction, graph manipulation,
  transient form state and high-frequency visual updates.
- Use Route Handlers for HTTP endpoints, SSE, uploads and external callbacks.
- Use Server Actions only for short, explicit mutations. They are public
  server entry points and must perform their own authorization checks.
- Keep the Interactive Interface Bridge in a `server-only` module. Browser
  code must never import it.

The application must not become a second production control plane. MAO's Bun
control plane remains authoritative for production units, Machines, instance
generations, approvals, idempotency, receipts and production facts.

## Approved baseline stack

- Next.js App Router
- React and TypeScript
- Bun for development, tests, builds and production startup
- PostgreSQL for durable interface-owned state when the interface introduces
  app-owned drafts, preferences or other application-specific records. The
  current baseline keeps production/interface facts, runtime generations and
  action ledgers in the MAO Bun control-plane store, so a second database is
  not required for those records.
- SSE for live status updates unless a WebSocket requirement is explicitly
  approved and tested
- React Flow or the repository's graph primitives for topology views
- Playwright for browser workflows

A component library, chart library or additional framework may be introduced
only with a short decision record explaining the user task it improves, its
accessibility behavior, its bundle and deployment impact, and its removal or
rollback path. Do not replace Next.js with another application framework.

## Domain and control-plane boundary

- Bind the interface to stable `productionUnitId` values.
- Resolve each binding's current primary Machine at request time.
- Bind controlled calls to `interfaceId`, `bindingId`, `productionUnitId`,
  `machineId`, `instanceRef`, `apiRevision` and `requestId`.
- Use the Interactive Interface Bridge for every Machine read or write.
- Never call a Machine URL directly from Next.js application code.
- Never access the MAO control-plane database from the application.
- Never expose Machine credentials, Vault references or database credentials to
  browser code.
- Treat stale generations, missing bindings, degraded dependencies and unknown
  effects as explicit states.
- Route all writes through the existing MAO authorization, approval,
  idempotency and receipt boundaries.
- The Bun control plane's Machine adapter invokes the fixed Machine endpoint
  `POST /api/interactive-interface/operations`. The adapter must pass the
  binding identity and request ID, attach the private instance proof, and
  accept only an explicit `accepted` or `returned` response. A missing
  adapter, stale instance, non-2xx response or transport timeout must remain a
  visible failure or unknown effect. When the Machine is unavailable or its
  instance generation is stale, the control plane may create a durable pending
  action request and return `queued`, but the UI must label it pending and it
  must never be presented as a Machine effect. A synthetic `queued` result is
  not a Machine effect.
- Do not replay an operation with an unknown effect. Reconcile it through the
  original request and evidence contract.
- Keep any interface-owned drafts, preferences or application-specific
  records in a separate PostgreSQL schema when that state is introduced.
  Production/interface facts, runtime generations and action ledgers remain
  owned by the MAO Bun control-plane store and the Machine contract. Never
  create a second source of truth for those records.

## API and caching rules

- Server Components may call server-only service modules directly. Do not call
  the application's own Route Handler over HTTP for internal reads.
- Route Handlers must authenticate the caller, resolve the interface scope,
  validate input and return a typed response.
- Every mutation rechecks authorization on the server, even when the UI hides
  the action.
- Production and permission data must be dynamically read or explicitly scoped
  to a safe cache key. Never share cached data across users, interfaces,
  business systems or Machine generations.
- Long-running operations return a durable request identity quickly. Progress
  is read from MAO events or status endpoints through SSE and recovery queries.
- SSE responses must disable proxy buffering and must close cleanly when the
  caller loses scope or the interface generation is retired.

## UI contract

The user's concrete task determines the presentation. This skill does not choose
or imply a default profile, visual language, navigation model, page skeleton,
content hierarchy or interaction metaphor. An interface may become a voice
assistant, conversation, table, canvas, chart, workflow, enterprise back office,
control surface or another form. Those are examples for discussion only and are
never defaults or required categories.

When a requirement is incomplete or could produce different business outcomes,
pause and ask a concrete question about the user, task, data, permissions,
expected result or failure handling. Do not guess a business layout or turn a
reference example into a product requirement. Keep the platform implementation
neutral and put business-specific UI in the authored release.

The platform exposes optional context capabilities and typed primitives. The
authored interface decides which capabilities are visible, where they appear and
how they are expressed. If a capability is relevant to the task, make it
accessible without relying on color alone:

- interface lifecycle and serving state
- last update time and data freshness
- every production unit included in an aggregate view, or an explicit drill-down
  path to each included unit
- dependency health for each binding
- the scope and expected result of a control action
- pending, succeeded, failed, cancelled and unknown outcomes

The baseline template renders an empty mount surface when no authored content is
published. It contains no default copy, navigation, business labels, summary
cards, charts, control buttons or profile preference. Common primitives and
libraries may be supplied, but they accept authored labels, data and behavior.

The orchestration view may render interface bindings as read-only virtual
curves. These edges must carry `metadata.virtual = true`, must not participate
in the production material DAG, and must not be editable as production
connections.

If the authored release is intended to be opened directly by a user, its
deployment manifest may provide an explicit absolute `publicEndpoint`. The
control plane keeps this address separate from the supervisor's loopback health
endpoint and never derives a public URL from an internal port. Non-loopback
HTTP addresses are rejected. A missing public endpoint means the interface can
still be healthy and usable through its approved integration, but the
orchestration UI must not invent or display a link. Stopped, blocked and stale
generations must clear the public endpoint from projections.

Keep visualization, inspection and control as distinct actions. A chart,
assistant response, voice prompt or other surface may summarize a state, but a
control affordance must identify the affected production units and the current
Machine generation before execution.

## Design references

Use the following as principles rather than as a requirement to copy a visual
style:

- Apple Human Interface Guidelines for hierarchy, navigation, direct
  manipulation, feedback, focus and progressive disclosure.
- Material 3 for design tokens, adaptive layout, component states, elevation,
  motion and responsive surfaces.
- WCAG 2.2 and WAI-ARIA Authoring Practices for contrast, keyboard behavior,
  semantic names, focus management, live regions and error reporting.

The project may establish its own visual language. It must define tokens for
color, typography, spacing, shape, motion and status. It must support light and
dark themes where the host application supports them, and must preserve user
data without translating or rewriting it.

## Required design and implementation artifacts

Before implementation, record:

1. User roles and the concrete top tasks for each role. If they are unclear,
   record the questions asked and the answers before implementation.
2. The interface lifecycle and dependency state matrix.
3. The production-unit binding and Machine Bridge contract.
4. The API, authorization and idempotency contract.
5. The user-selected presentation, if one exists, with desktop and narrow-screen
   wireframes or rendered examples, and the context-capability placement decisions.
6. The visual token set and component state examples.
7. Any deviation from this skill and its expected rollback path.

For a new control action, include a success receipt, a failed receipt, an
unknown-effect recovery path and a stale-generation test before publishing it.

## Validation

Run the checks that apply to the change:

- Bun and TypeScript checks
- Next.js production build
- Interactive Interface Bridge contract tests
- interface state and lifecycle tests
- permission and stale-generation tests
- SSE reconnect and cancellation tests
- Playwright desktop and narrow-screen workflows
- keyboard and accessibility checks
- `bun run docs:check`
- `bun run verify:bun` before pushing

Do not claim a production deployment from a type check or a static build. A
live claim requires a real started interface, a real Bridge boundary and an
observed end-to-end receipt.

## Delivery rules

- Keep implementation, specification and acceptance tests consistent.
- Register every new acceptance test in `spec/system/testing.md`.
- Use staged commits with English Conventional Commit titles.
- Preserve unrelated worktree changes.
- Re-run the full verifier after the last deliverable change and before push.

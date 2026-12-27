# MAO Interactive Interface

This is the full-stack user-facing application for an `interactive interface`.

It is a modular Next.js App Router application running as one Bun process or one
pinned container. UI, server-side application services, BFF routes and session
handling stay in the same deployable unit. The MAO Bun control plane remains the
owner of production/interface facts, runtime generations and action ledgers.
If this application adds drafts, preferences or other app-owned records, those
records use a separate PostgreSQL schema and remain scoped to this interface.

## Runtime boundary

The application never calls a Machine URL directly. All production reads and
writes go through the server-only `InteractiveInterfaceBridge` in `lib/bridge.ts`.
The bridge forwards a typed scope and operation contract to the MAO Bun control
plane. Browser code only calls this application's route handlers.

Set `MAO_CONTROL_PLANE_URL` for a live control plane. `MAO_CONTROL_PLANE_TOKEN`
is optional for local development and must be supplied through the server
runtime, never through `NEXT_PUBLIC_*` variables.

### Browser identity boundary

The default deployment uses `MAO_INTERFACE_ACTOR_JSON` as one server-side
application actor. Browser-supplied actor, role and scope headers are ignored.
This mode is suitable for a deployment-scoped front end and does not provide
per-user authorization by itself.

For a reverse proxy that already authenticates each browser request with a MAO
Bearer token, set `MAO_INTERFACE_FORWARD_AUTH=1`. The Next.js BFF then forwards
the request's `Authorization: Bearer ...` header to the control plane while
keeping the token out of the actor JSON body. The control plane must be
configured with its normal `MAO_AUTH_SCOPES_JSON` or `MAO_AUTH_TOKEN` policy and
performs the authoritative scope and role check on every request. Missing or
malformed forwarded credentials are not replaced by the deployment token.

## Commands

```text
bun install
bun run dev
bun run check
bun run build
bun run test
```

The application intentionally does not own production truth. In the current
baseline, production/interface facts, runtime generations and action ledgers
are read from the MAO control plane. Any future app-owned durable state must be
stored in its separate PostgreSQL schema and reconciled with the control plane
using the interface and binding identifiers returned by the bridge.

The baseline surface is intentionally empty when no authored manifest is published. It does not choose a business layout, navigation, profile, wording or control model. Authors define the presentation for the concrete user task. If the task is unclear, ask focused questions before changing the surface.

## User-facing deployment address

An authored release may declare an explicit absolute `publicEndpoint` in its
runtime manifest when a gateway or port mapping makes that address reachable by
users. The supervisor's loopback health endpoint remains internal and is never
used as a browser URL. Non-loopback HTTP addresses are rejected. Without an
explicit public endpoint, the control plane does not invent a link.

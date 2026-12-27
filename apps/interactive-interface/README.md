# MAO Interactive Interface

This is the full-stack user-facing application for an `interactive interface`.

It is a modular Next.js App Router application running as one Bun process or one
pinned container. UI, server-side application services, BFF routes, sessions and
interface-owned state stay in the same deployable unit.

## Runtime boundary

The application never calls a Machine URL directly. All production reads and
writes go through the server-only `InteractiveInterfaceBridge` in `lib/bridge.ts`.
The bridge forwards a typed scope and operation contract to the MAO Bun control
plane. Browser code only calls this application's route handlers.

Set `MAO_CONTROL_PLANE_URL` for a live control plane. `MAO_CONTROL_PLANE_TOKEN`
is optional for local development and must be supplied through the server
runtime, never through `NEXT_PUBLIC_*` variables.

## Commands

```text
bun install
bun run dev
bun run check
bun run build
bun run test
```

The application intentionally does not own production truth. Its durable state
must be stored in the interface-owned database and reconciled with the control
plane using the interface and binding identifiers returned by the bridge.

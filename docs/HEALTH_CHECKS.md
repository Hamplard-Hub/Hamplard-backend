# Health probes: liveness and readiness (issue #500)

| Endpoint | Question it answers | Touches dependencies? | Failure |
|---|---|---|---|
| `GET /health/live` | Is the process running and able to answer HTTP? | **No** — no database, Redis, Stellar RPC or any other network call | Only if the process is hung/dead (no response) |
| `GET /health/ready` | Can this instance serve requests right now? | PostgreSQL and Redis, each with a timeout | `503` when a critical dependency is down or times out |

Both are unauthenticated and **excluded from rate limiting** (both the per-IP
`RateLimitMiddleware` and the per-role `RoleThrottlerGuard`). The exclusion is an
*exact* path match on `<API_PREFIX>/health/live` and `<API_PREFIX>/health/ready`,
so no other route is affected. A `429` would otherwise look like "unhealthy" to an orchestrator.

The pre-existing `GET /health` (database, event-poller checkpoint, virus scanner)
and `GET /health/checkpoint` are unchanged. Use `/health/live` and `/health/ready`
for probes instead of `/health`.

## `GET /health/live`

```json
{ "status": "ok", "uptimeSeconds": 1234 }
```

Liveness intentionally checks nothing external. If a probe restarted pods whenever
Redis or Stellar RPC was slow, a dependency incident would turn into a restart
storm of healthy processes. A liveness failure should mean "restarting this
process is the fix".

## `GET /health/ready`

Healthy (`200`):

```json
{ "status": "ok", "info": { "database": { "status": "up" }, "redis": { "status": "up" } }, "error": {}, "details": { "...": "..." } }
```

Unhealthy (`503`):

```json
{
  "status": "error",
  "info": { "database": { "status": "up" } },
  "error": { "redis": { "status": "down", "reason": "timeout" } },
  "details": { "...": "..." }
}
```

* `database` — `SELECT 1` through Prisma.
* `redis` — `PING` (must answer `PONG`) on the shared rate-limit connection. Redis is
  required because queues (BullMQ), distributed cron locks, caching and rate
  limiting depend on it.
* Each check is bounded by `HEALTH_CHECK_TIMEOUT_MS` (default `2000`); a hanging
  dependency yields `reason: "timeout"` instead of blocking the probe.
* `reason` is only `timeout` or `unavailable`. Driver error messages (which may
  contain hosts, ports or credentials) are logged server-side and never returned.
* **Stellar RPC is deliberately not checked.** Only enrollment verification needs it
  synchronously; failing readiness on an RPC outage would pull every pod out of
  rotation and take down unrelated endpoints. Event-poller state is available at
  `GET /health/checkpoint`.
* The virus scanner is not part of readiness either (it affects uploads only) and
  stays in `GET /health`.

## Kubernetes example

```yaml
livenessProbe:
  httpGet: { path: /api/v1/health/live, port: 3000 }
  periodSeconds: 10
  timeoutSeconds: 2
  failureThreshold: 3
readinessProbe:
  httpGet: { path: /api/v1/health/ready, port: 3000 }
  periodSeconds: 5
  timeoutSeconds: 3        # keep above HEALTH_CHECK_TIMEOUT_MS
  failureThreshold: 2
startupProbe:
  httpGet: { path: /api/v1/health/live, port: 3000 }
  periodSeconds: 5
  failureThreshold: 30
```

Load balancers (ALB/NLB/nginx) should use `/health/ready` as the target health
check; it is the one that should remove an instance from rotation without restarting it.
Replace `/api/v1` with your `API_PREFIX`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `HEALTH_CHECK_TIMEOUT_MS` | `2000` | Per-dependency timeout for `/health/ready` (invalid values fall back to the default) |
| `API_PREFIX` | `api/v1` | Prefix used to match the probe paths in the rate limiters |

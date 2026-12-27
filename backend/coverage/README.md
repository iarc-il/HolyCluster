# Coverage sample storage

The command uses PostgreSQL for mismatch examples. It uses the PostgreSQL
settings from `shared.settings.PostgresSettings`. Each write uses one
READ COMMITTED transaction. The shared helper prevents duplicate rows and
applies the retention limit and row cap in that transaction.

The comparator keeps examples for 24 hours, retains at most 1,000 rows per
service and direction, and writes at most 10 examples per minute for each
scope. These are fixed safety limits, not deployment settings.

A scope is one service and one direction (`holy_only` or `service_only`).
The row cap and write rate apply to each scope. A zero row cap keeps no rows.
Retention uses the finalization time. The helper removes old and excess rows
when a write occurs in that scope. There is no periodic cleanup task.

The sink permits one write attempt per `60 / rate` seconds. It has no burst
credit. Each scope must wait for one full interval after startup. A restart
cannot refill the quota. Failed writes also consume an interval. Database
errors propagate to the caller; a retry within the interval can be skipped.
The write limit affects examples only. Outcome metrics still count all results.
Skipped examples leave the pending sample queue. A warning reports skips at
most once per minute across all scopes. It contains no spot data.

Source time must be `HHMM` or `HHMMZ`. Invalid times cause the example to be
skipped. Observation time uses `observed_at` metadata (an aware datetime or ISO
string), then `timestamp` metadata (epoch seconds), then the window start.
All stored timestamps use UTC. The digest uses the stable sample ID, not the
finalization time. The sink preserves callsigns, frequency, and comment text.
The matcher limits the source sample size before the sink receives it.

`run()` requires an explicit sink. Tests can pass `DisabledSampleSink` or
`MemorySampleSink`. `run_with_database()` creates the real sink and disposes
of the engine after shutdown.

## Outbound requests

Each feed gets its HTTP session from `shared.request_guard.RequestGuard`. Do not
create a session in another way. The guard applies these limits to each feed:

- It sends a user agent with the project name, site and contact address.
- It permits three times the healthy request rate in each clock hour.
- HTTP 401 or 403 stops all requests until an operator clears the block.
- `Retry-After` on HTTP 429 or 503 pauses requests for that time.

The state is in Valkey, so a restart or deployment does not reset it. After you
agree with the site's operator, clear a block with
`valkey-cli DEL request-guard:<feed>:blocked`. The feed continues in a minute.

To stop a feed at once, add its name to `DISABLED_FEEDS` in `.env` and run
`docker compose up -d collector coverage`. DX Data is also disabled in
`ENABLED_SERVICES`, because its operator asked us to stop.

### Before you add a feed

1. Read the site's terms and `robots.txt`. If they do not clearly permit
   automated access, ask the operator. Record the answer in the pull request.
2. Agree on a request rate, or use a documented public API at its stated rate.
   Set `poll_interval` and `requests_per_hour` from it.
3. Save a real reply in `coverage/tests/captured`. Do not guess formats. Include
   unusual values, such as frequencies above 1 GHz.
4. Skip and count a spot that cannot be parsed. Do not reconnect because of it.
5. Let errors reach `run_adapter`, or return `Snapshot(lost=True)`. Do not retry
   in the feed.
6. Add the adapter to `ADAPTERS`. `test_request_rates.py` then simulates an hour
   of failures for it.

## Tests

Run these commands from `backend`:

```sh
uv run pytest coverage/tests
uv run ruff check .
uv run ruff format --check .
uv lock --check
```

Set `COVERAGE_TEST_DATABASE_URL` to an asyncpg SQLAlchemy URL to enable the
PostgreSQL test. Use a test database where the test user can create schemas.
The test creates a unique schema and removes it after the test.

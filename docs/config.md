# Configuring the MTA GTFS-RT normalization service

| environment variable   | default                            | unit                                           | description                     |
| ---------------------- | ---------------------------------- | ---------------------------------------------- | ------------------------------- |
| `$PORT`                | `3000`                             |                                                | Which port to serve the API on. |
| `$METRICS_SERVER_PORT` | _any available high-numbered port_ | Which port to serve the Prometheus metrics on. |
| `$LOG_LEVEL_SERVICE`   | `info`                             |                                                | How many general logs to print. |

## Schedule feed imports

| environment variable                  | default                                    | unit | description                                                                                                                                                                                                            |
| ------------------------------------- | ------------------------------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$LOG_LEVEL_SCHEDULE_DATA`            | `info`                                     |      | How many logs to print regarding Schedule data imports.                                                                                                                                                                |
| `$LOG_LEVEL_POSTGIS_GTFS_IMPORTER`    | `warn`                                     |      | How many logs to let `postgis-gtfs-importer` print, which are quite verbose.                                                                                                                                           |
| `$SCHEDULE_FEED_REFRESH_INTERVAL`     | `15 * 60`                                  | s    | How often to check if MTA's Schedule feed has changed, minus the duration it took last time to check. Conditional HTTP requests are used when MTA supplies validators.                                                 |
| `$SCHEDULE_FEED_REFRESH_MIN_INTERVAL` | `60`                                       | s    | Minimum time to wait between attempts to check if MTA's Schedule feed has changed. Effectively a lower bound for `$SCHEDULE_FEED_REFRESH_INTERVAL`.                                                                    |
| `$SCHEDULE_FEED_STALE_AFTER`          | `2 * 60 * 60`                              | s    | Maximum time since a successful upstream check before `/health` reports unhealthy.                                                                                                                                     |
| `$SCHEDULE_FEED_USED_RETENTION`       | `24 * 60 * 60`                             | s    | How long to retain a schedule digest after its last schedule or realtime request. The latest digest is always retained.                                                                                                |
| `$SCHEDULE_FETCHING_USER_AGENT`       | `mta-subway-gtfs-rt-proxy v${pkg.version}` |      | [HTTP `User-Agent`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/User-Agent#specifications) to use while fetching the Schedule feed from MTA.                                                             |
| `$GTFS_TMP_DIR`                       | `/tmp/gtfs`                                |      | Where to cache MTA's Schedule feed. Note that this directory _does not_ get cleared automatically!                                                                                                                     |
| `$SCHEDULE_FEED_DB_NAME_PREFIX`       | `gtfs_`                                    |      | Prefix to add to the PostgreSQL database name(s) when importing the Schedule feed (versions). Note that databases with this prefix may get deleted automatically! See also `postgis-gtfs-importer`'s docs for details. |

### database access

Access to the PostgreSQL database(s) can be configured using the [libpq environment variables](https://www.postgresql.org/docs/14/libpq-envars.html).

In addition, the `$PG_POOL_SIZE` environment variable determines how many simultaneous connections to the database will be kept open in the connection pool.

## Realtime feed processing

| environment variable                | default                                | unit | description                                                                                                                                                                                                   |
| ----------------------------------- | -------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$LOG_LEVEL_REALTIME_FETCHING`      | `info`                                 |      | How many logs to print regarding Realtime data fetching.                                                                                                                                                      |
| `$REALTIME_FEED_FETCH_INTERVAL`     | `30`                                   | s    | How often to fetch MTA's Realtime feeds, minus the duration it took last time.                                                                                                                                |
| `$REALTIME_FEED_FETCH_MIN_INTERVAL` | `30`                                   | s    | Minimum time to wait between fetches of each MTA Realtime feed. Effectively a lower bound for `$REALTIME_FEED_FETCH_INTERVAL`.                                                                                |
| `$REALTIME_FETCHING_USER_AGENT`     | `mta-subway-gtfs-rt-proxy v${version}` |      | [HTTP `User-Agent`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/User-Agent#specifications) to use while fetching the Realtime feeds from MTA.                                                   |
| `$MTA_API_ACCESS_KEY`               | _none_                                 |      | API key to use when fetching the Realtime feeds from MTA's API.                                                                                                                                               |
| `$LOG_LEVEL_MATCHING`               | `warn`                                 |      | How many logs to print regarding the matching of Realtime data against Schedule data.                                                                                                                         |
| `$MATCH_CONCURRENCY`                | `os.availableParallelism()`            |      | The process-wide number of `FeedEntity`s to match concurrently across all Realtime feeds and retained Schedule versions. Must be a positive integer. Database pool size and server CPU also limit throughput. |
| `$MATCH_DB_TIMEOUT`                 | `5 * 60`                               | s    | Maximum time to wait for a database connection, and for each database query, while matching. Keeps a connection that died mid-query from blocking a Realtime feed's processing forever.                       |
| `$REALTIME_PROCESSING_STALL_AFTER`  | `15 * 60`                              | s    | If processing a single Realtime feed update takes longer than this, `/live` and `/health` report failure so that the process gets restarted.                                                                  |

Schedule lookups first select candidate trip IDs from `trips` before expanding
`arrivals_departures`. Immutable lookup results (including misses) use a global
LRU cache, keyed by the full schedule digest, database pool, query and parameters.
The cache never stores realtime predictions or matching decisions; closing a
matcher invalidates its entries. Matching cache-hit bursts and feed encoding yield
to HTTP I/O; fully encoded aggregate variants publish atomically, and an older
concurrent encode cannot replace a newer snapshot. Schedule databases must remain immutable after
import, as they are in the normal versioned importer workflow.

- `SCHEDULE_LOOKUP_CACHE_ENTRIES` (default `10000`) caps entries across all versions.
- `SCHEDULE_LOOKUP_CACHE_ROWS` (default `200000`) also caps the total cached rows.

Both limits must be nonnegative integers. Set either to `0` to disable caching.
Oversized results are returned normally without caching. The
`schedule_lookup_cache_requests_total{result="hit|miss|coalesced"}` counter and
`schedule_lookup_cache_entries` / `schedule_lookup_cache_rows` gauges expose use
without trip or query labels. This does not change schedule retention or enable
history recovery.

By default, each MTA Subway Realtime feed group is fetched from MTA's v2 feeds,
e.g. `https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct-v2%2Fgtfs-ace`.
The following variables override the upstream URL for each group:

- `$NYCT_SUBWAY_1234567_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_ACE_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_BDFM_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_G_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_JZ_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_L_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_NQRW_REALTIME_FEED_URL`
- `$NYCT_SUBWAY_SI_REALTIME_FEED_URL`

Set an override to `-` to disable that source. The aggregate `nyct_subway` feed
waits for every configured source; disabled sources are not included in its
readiness set.

## `StopTimeUpdate`s storing & restoring

| environment variable                        | default       | unit | description |
| ------------------------------------------- | ------------- | ---- | ----------- |
| `$STOP_TIME_UPDATES_MAX_AGE_SECONDS`        | `3 * 60 * 60` | s    |             | How long to store previous `StopTimeUpdate`s in the database for. |
| `$STOP_TIME_UPDATES_CLEAN_INTERVAL_SECONDS` | `60 * 60`     | s    |             | How often to purge old `StopTimeUpdate`s from the database.       |

### History-pinned subway schedules

Set both `GTFS_HISTORY_PIN_BUCKET` and `GTFS_HISTORY_PIN_SOURCE_ID` to enable
recovery of the collector's immutable subway day pins. The proxy reads only the
previous, current and next New York service dates. Missing proxy versions are
restored from the acknowledged original archive after verifying the capture,
original ZIP and importer digests. A newer timetable never replaces a day pin.

The role needs S3 GetObject access to that source's pin records, capture manifests
and bodies, plus ListBucket restricted to the pin directory. Discovery failures
stop imports and pruning for that refresh. Archive recovery failures keep known
pins protected while unrelated versions follow the normal HTTP lease policy.
Restored versions retain their earlier observation order so recovery cannot
promote an older schedule to the latest upstream head. Recovery creates no new
history observations or S3 objects.

Deploy the read policy and recovery-capable image before enabling these settings.
GTFS history retention remains paused independently of this proxy cache policy.

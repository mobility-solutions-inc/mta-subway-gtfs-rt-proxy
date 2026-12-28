# MTA GTFS-RT consolidation & normalization service

**An HTTP service that consolidates and normalizes the [MTA (NYCT)](https://en.wikipedia.org/wiki/New_York_City_Transit_Authority) [GTFS-Realtime (GTFS-RT)](https://gtfs.org/realtime/) [Subway feeds](https://api.mta.info/).**

It is used to feed an [OpenTripPlanner (OTP)](https://www.opentripplanner.org) instance with realtime data.

## How it works

### Problems with the MTA feeds

[MTA](https://en.wikipedia.org/wiki/Metropolitan_Transportation_Authority)/[NYCT](https://en.wikipedia.org/wiki/New_York_City_Transit_Authority) offers both a set of [GTFS Schedule](https://gtfs.org/schedule/) [feeds](https://new.mta.info/developers) feeds (that express the lines' schedule as planned in advance) and a set of [GTFS Realtime (GTFS-RT)](https://gtfs.org/realtime) feeds (that each contain all deviations from the respective Schedule feed).

However, they deviate from the spec in four significant ways:

1. The **Realtime feeds do not (re-)use the trip IDs from the Schedule feed** (we use the ["supplemented" Schedule feed](https://new.mta.info/developers)) but only the last part of them (or arbitrary ones in some cases). This means that consumers cannot easily determine _which_ scheduled trains are canceled, delayed, etc. – The _Matching_ section below describes this service's approach to this.
2. The **Realtime feeds use a [proprietary extension](https://web.archive.org/web/20240220224602/https://api.mta.info/GTFS.pdf)** that considers _all_ trains within a time frame canceled whose status is not _explicitly_ specified otherwise. This means that consumers that do not support this extension will interpret the Realtime feed in a way that is at least very misleading to commuters, not showing these trips as canceled even though effectively they are. – The _Trip replacement periods_ section below describes how this service transforms the MTA-proprietary format into a spec-compliant one.
3. The **Realtime feeds omit the scheduled stops that a train runs through** instead of marking them `SKIPPED`. Each `TripUpdate` lists the train's entire path, so an omitted stop is one the train doesn't serve, but the spec makes consumers propagate the previous stop's delay into an omitted stop. When a train runs faster than scheduled across such stops, it then appears to reach the next stop before it left the omitted one, and consumers like OpenTripPlanner reject the entire `TripUpdate` (`NEGATIVE_HOP_TIME`). – The _Matching_ section below describes how this service marks these stops.
4. The **Realtime feeds have a `VehiclePosition` for trips that no train runs yet**. MTA marks these trips with `nyct_trip_descriptor.is_assigned: false` and positions them at their first stop, up to an hour before departure, so consumers show trains that don't exist. – The _Unassigned trips_ section below describes how this service removes them.

This service fetches the GTFS Realtime feed periodically and processes it as described below in detail, so that **consumers (e.g. [OpenTripPlanner](https://opentripplanner.org)) can process the resulting transformed feed as-is**, without MTA-specific customizations.

### 0. Restoring of past `StopTimeUpdate`s

MTA's GTFS Realtime API omits a `StopTimeUpdate` from a `TripUpdate` as soon as it is in the past (as in: the train/"run" has left the stop). While the specification allows this – it says that "it is possible, although inconsequential, to also provide updates for preceding stops" –, such behavior requires consumers that want to show the entire trip's state to the user to store the latest known realtime data for each `StopTimeUpdate`.

On behalf of the consumers, **this service "restores" previously seen (usually past) `StopTimeUpdate`s** by, whenever the Realtime feed is processed, simultaneously:

- writing all current `StopTimeUpdate`s into a database table, along with the `stop_id` and their `TripUpdate`'s `trip_id` & `start_date`, to be used in a later.
- querying previously stored ("seen") `StopTimeUpdate`s that match the feed (again using `stop_id`, `trip_id` & `start_date`), and adding filling in the `TripUpdate`'s `StopTimeUpdate`s, so that includes even those in the past.

### 1. Matching

While the Realtime feed's `trip_id`s do not match with those in the Schedule feed, together with the `route_id` and `start_date`, we can uniquely identify the train/"run" of the trip in the Schedule data in almost all cases.

Or put in another way: **As soon as `(realtime trip_id, route_id, start_date)` uniquely identifies a train/"run" within the Schedule data, we consider this a "match" and assign the Schedule's `trip_id` to the respective realtime entity**. This process, which we call "matching", is repeated for each realtime entity (`TripUpdate`, `VehiclePosition` or `Alert`) whenever the upstream Realtime feed is fetched from MTA (periodically).

MTA's v2 feeds number `stop_sequence` & `current_stop_sequence` along the train's actual path, so a train that runs through scheduled stops has values that don't line up with the Schedule feed's. If matching with them fails, we retry by `stop_id` alone, for `TripUpdate`s & `VehiclePosition`s alike.

Once a `TripUpdate` is matched, every scheduled stop between two of its listed stops that it omits gets a `StopTimeUpdate` with `schedule_relationship: SKIPPED`. Stops before the first or after the last listed one stay unmarked, because the train's path may start or end elsewhere.

This service first imports it into a [PostgreSQL](https://www.postgresql.org) database using [`postgis-gtfs-importer`](https://github.com/mobidata-bw/postgis-gtfs-importer) and [`gtfs-via-postgres`](https://github.com/public-transport/gtfs-via-postgres), and later queries the database while _matching_ the realtime data.

### 2. Trip replacement periods

After the _matching_ process (see above), this service also normalizes the Realtime feed's proprietary `TripReplacementPeriod`s by:

1. for each `TripReplacementPeriod`, querying all trains/"runs" within its `[replacement_period.start, replacement_period.end]` time frame;
2. for each train/"run", generating a `TripUpdate` with `trip.schedule_relationship: CANCELED`, except if the train/"run" already has an entity (usually a `TripUpdate`) in the upstream Realtime feed that explicit specifies it's status.

Just like the _matching_, this process – which we call "applying the trip replacement periods" – happens whenever we fetch the upstream Realtime feed.

### 3. Unassigned trips

MTA assigns a train to a trip once the train is at the trip's origin terminal; until then, the trip's `nyct_trip_descriptor.is_assigned` is false. After the trip replacement periods are applied, **this service drops the `VehiclePosition` of each trip that has no train assigned**, because no vehicle is behind it. The trip's `TripUpdate` stays, with its predicted departures.

### Multiple Realtime feeds per Schedule feed

With some MTA/NYCT subsystems, there are multiple Realtime feeds per Schedule Feed; For example, the Subway Schedule feed covers all lines (`A`-`G`, `J`, `L`, `M`, `N`, `Q`, `R`, `W`, `Z`, `1`-`7`, as well as `SIR`), while the Realtime feeds are split into groups (`A`/`C`/`E`, `B`/`D`/`F`/`M`, etc.).

This is why the **processing steps described above happen for _each_ Realtime feed**.

> [!NOTE]
> This service currently only handles the `1` Subway Schedule feed (and its corresponding `r` Realtime feeds). It _does not_ process MTA's other `s` Schedule feeds (Manhattan buses, Long Island Rail Road, etc.). So there are only `1 * r` instead of `s * r` Realtime/Schedule pairs.
> The upstream [PR #1](https://github.com/cedarbaum/mta-subway-gtfs-rt-proxy/pull/1) adds support for >1 Schedule feeds.

### Multiple feed versions

MTA/NYCT publish a new "version" of each Schedule feed from time to time, with a timing that we have no control over.

Because we also _cannot_ coordinate when both this service _and its consumers_ switch to the latest _version_, **a period of time occurs during which this service still has the previous/old _version_ while the consumer already has the latest**, or vice versa. Some consumers might also deploy their systems in a [blue-green fashion](https://en.wikipedia.org/wiki/Blue–green_deployment), in which case they would require _matched_ Realtime feeds for >1 Schedule feed _versions_ simultaneously.

However, **a Realtime feed is only ever compatible with _one_ Schedule feed _version_**, because the agency/route/trip IDs need to match. This is why we also **support multiple _versions_ of the Schedule feed simultaneously**, allowing each consumer's instance to request the Realtime feed it can process.

#### Trains of a newer version

MTA republishes the supplemented Schedule feed during the day, for example when it reroutes lines on short notice. A consumer still using an earlier _version_ lacks the trips of such a newer plan, so their trains don't match its _version_, while the trip replacement periods cancel the replaced trips.

So when a train doesn't match a _version_, we match it against the newest imported _version_. If that schedules it, and the consumer's _version_ doesn't have a trip with the same `trip_id`, we publish the train as a [`NEW`](https://gtfs.org/documentation/realtime/reference/#enum-schedulerelationship-1) trip: its `TripUpdate` uses the newest _version_'s `trip_id` & `trip_headsign`, and its journey consists of the listed stops that the newest _version_'s trip serves, each with its realtime time & its `scheduled_time`. Its `VehiclePosition`s refer to the same `trip_id`.

With `sv` being the number of imported Schedule feed _versions_, we end up with `1 * sv * r` Realtime feeds. The latest version is always retained. Versions requested by a consumer are retained for 24 hours after their most recent request, while superseded unused versions are removed.

By letting consumers send the _digest_ (a.k.a. [hash](https://en.wikipedia.org/wiki/Hash_function)) of the Schedule feed _version_ they're using (as a query parameter, see the _API_ section), we respond to them with the corresponding _matched_ Realtime feed. This opens a large period of time where consumers can switch (the) Schedule feed _version(s)_ according to their operational requirements.

## Installation

Use Node.js 26 or newer. Install Corepack explicitly; Node.js 26 does not bundle it.

```shell
git clone https://github.com/mobility-solutions-inc/mta-subway-gtfs-rt-proxy.git
cd mta-subway-gtfs-rt-proxy
npm install --global corepack@0.36.0
corepack enable
pnpm install
pnpm run build
```

## Usage

### HTTP API

- `GET /schedule-feeds` lists archived schedule versions and identifies the
  latest successfully imported digest.
- `GET /schedule-feeds/:digest` downloads the exact supplemented GTFS ZIP for
  that digest and renews its retention lease.
- `GET /feeds/:feed?schedule-feed-digest=:digest` serves a combined normalized
  GTFS-Realtime feed.
- `GET /feeds/:feed/trip-updates?schedule-feed-digest=:digest` and
  `GET /feeds/:feed/vehicle-positions?schedule-feed-digest=:digest` serve the
  entity-specific feeds used by OpenTripPlanner.
- `GET /history/nyct_subway/trip-updates`,
  `GET /history/nyct_subway/vehicle-positions` and
  `GET /history/nyct_subway/schedule.zip` serve the newest matched schedule
  version to the history collector, without renewing its retention lease. The
  `x-ontra-schedule-digest` and `x-ontra-schedule-sha256` headers name that
  version.
- `GET /health` and `GET /ready` expose health and startup readiness.
- `GET /live` fails once processing a realtime feed update has stalled (see
  `$REALTIME_PROCESSING_STALL_AFTER`), so that the process gets restarted.

The service checks the MTA supplemented schedule every 15 minutes and imports
only changed content. It always retains the latest digest and retains requested
digests for 24 hours after their most recent request, allowing a running or
recently rolled-back OTP graph to continue receiving matching realtime data.

For OpenTripPlanner, use the aggregate Subway endpoints:

- `/feeds/nyct_subway/trip-updates?schedule-feed-digest=:digest`
- `/feeds/nyct_subway/vehicle-positions?schedule-feed-digest=:digest`

The aggregate is published only after every configured MTA Subway source has
produced a normalized result for that schedule digest. Each later source refresh
replaces only that source's contribution. The per-group endpoints, such as
`/feeds/nyct_subway_ace/trip-updates`, remain available for diagnostics, but
configuring them as separate full-dataset updaters for one OTP feed ID causes
the updaters to replace one another.

The aggregate keeps the last trains of a source that stopped updating, under a
current timestamp. The history endpoints must not record those as new
observations, so they leave out every source whose own timestamp is more than
two minutes old and name it in `x-ontra-stale-feeds`, for example
`nyct_subway_l`. The other sources are still served. When every source is that
old, they respond with `503`.

> [!IMPORTANT]
> By accessing the MTA feeds, you agree to [their terms and conditions](https://new.mta.info/developers/terms-and-conditions).

### database access

Using [`postgis-gtfs-importer`](https://github.com/mobidata-bw/postgis-gtfs-importer), the service imports the GTFS Schedule data into [PostgreSQL](https://www.postgresql.org) databases. Next to a "bookkeeping" database, one database is used for each version of the GTFS Schedule feed.

You can configure database access using the [libpq environment variables](https://www.postgresql.org/docs/14/libpq-envars.html). The PostgreSQL role/user used by the service will need the `CREATEDB` privilege/permission (see [`CREATE ROLE`'s docs](https://www.postgresql.org/docs/14/sql-createrole.html)).

Refer to [`postgis-gtfs-importer`'s docs](https://github.com/mobidata-bw/postgis-gtfs-importer/blob/v4/README.md) for more information.

### running

```shell
./start.js
```

If you want to see the logs in a human-readable format, pipe them through `pino-pretty`:

```shell
./start.js | ./node_modules/.bin/pino-pretty
```

By default, `mta-subway-gtfs-rt-proxy` obtains all eight MTA Subway Realtime feed groups (1/2/3/4/5/6/7, A/C/E, B/D/F/M, G, J/Z, L, N/Q/R/W, and Staten Island Railway) and matches them against the Schedule feed. The 7 and 7X services are included in MTA's combined numeric `gtfs` source; there is no separate `gtfs-7` source. You can customize this behaviour, as well as many others, [using environment variables](docs/config.md).

## Related

- [Original upstream repository](https://github.com/cedarbaum/mta-subway-gtfs-rt-proxy)
- [`nyct_gtfs` Python library](https://github.com/Andrew-Dickinson/nyct-gtfs) – Real-time NYC subway data parsing for humans

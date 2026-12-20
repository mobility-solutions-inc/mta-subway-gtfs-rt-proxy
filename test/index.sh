#!/bin/bash

set -euo pipefail
cd "$(dirname "$(realpath "$0")")"

postgis_gtfs_importer_bin="$(realpath ../postgis-gtfs-importer/node_modules/.bin)"
# make postgis-gtfs-importer's CLI dependencies callable, notably gtfs-via-postgres' gtfs-to-sql
export PATH="$postgis_gtfs_importer_bin:$PATH"

set -x

env | grep '^PG' || true

export MATCH_CONCURRENCY='1'

env REALTIME_FEED_FETCH_INTERVAL='1' REALTIME_FEED_FETCH_MIN_INTERVAL='1' \
	node --test ../dist/test/04-fetch-realtime-feed.js
node --test ../dist/test/05-aggregate-gtfs-rt.js
node --test ../dist/test/06-serve-gtfs-rt.js
node --test ../dist/test/07-match-trip-update.js
node --test ../dist/test/08-history-pins.js
node --test ../dist/test/09-history-pin-retention.js
node --test ../dist/test/11-schedule-lookup-cache.js
node --test ../dist/test/12-matching-budget.js
node --test ../dist/test/14-history-latest-feed.js
node --test ../dist/test/15-drop-unassigned-vehicle-positions.js

source 01-match-prepare.sh 'test_mta_2024_03_18'
env PGDATABASE=test_mta_2024_03_18 \
	node --test ../dist/test/01-match.js
psql -c 'DROP DATABASE "test_mta_2024_03_18"'

source 03-match-prepare.sh 'test_sample_gtfs_feed'
env PGDATABASE=test_sample_gtfs_feed TRIP_ID_SUFFIX_SEPARATOR='-' \
	node --test ../dist/test/03-match.js
psql -c 'DROP DATABASE "test_sample_gtfs_feed"'

# todo: rename to `10-service-end-to-end`?
source 02-service-prepare.sh
node --test ../dist/test/02-service.js
node --test ../dist/test/10-history-pin-restore.js

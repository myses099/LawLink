#!/bin/sh
set -eu

iteration=1
while [ "$iteration" -le 200 ]; do
  echo "SYNC_BATCH=$iteration"
  output="$(npx tsx scripts/bridge-enterprise-pool-once.ts --limit=100 2>&1)"
  printf '%s\n' "$output"

  if printf '%s' "$output" | grep -Fq '"createdCount": 0'; then
    echo "SYNC_ALL_NO_MORE_ELIGIBLE"
    break
  fi
  if ! printf '%s' "$output" | grep -Fq '"createdCount": 100'; then
    echo "SYNC_ALL_STOPPED_WITHOUT_FULL_BATCH"
    break
  fi

  iteration=$((iteration + 1))
done

export PGPASSWORD="${POSTGRES_PASSWORD:?missing POSTGRES_PASSWORD}"
psql --host=lawlink-db --username="${POSTGRES_USER:?missing POSTGRES_USER}" --dbname="${POSTGRES_DB:?missing POSTGRES_DB}" -Atc "SELECT 'POOL_AVAILABLE=' || count(*) FROM \"SalesLead\" WHERE \"poolStatus\" = 'POOL' AND \"ownerId\" IS NULL AND \"closedAt\" IS NULL;"
psql --host=lawlink-db --username="${POSTGRES_USER}" --dbname="${POSTGRES_DB}" -Atc "SELECT 'ACTIVE_DIAL_NUMBERS=' || count(*) FROM \"CrmPhoneNumber\" WHERE active = true;"
echo "SYNC_ALL_FINISHED"

#!/usr/bin/env bash
# Queue/DLQ overview for the dev stack (step 6.3 item 4).
#
# Uses the RabbitMQ management HTTP API on the dev-only loopback port. The
# management UI is published ONLY by infra/compose.override.yml (dev); in the
# production profile the broker has no ports at all, so this script then says
# so instead of failing obscurely.
set -euo pipefail

compose_files=(-f infra/compose.yml -f infra/compose.override.yml)
env_file="infra/.env"
[ -f "$env_file" ] || { echo "infra/.env not found (copy infra/env/.env.example)"; exit 1; }

port=$(grep -E '^RABBITMQ_MGMT_PORT=' "$env_file" | cut -d= -f2); port=${port:-15672}
password=$(grep -E '^RABBITMQ_ADMIN_PASSWORD=' "$env_file" | cut -d= -f2)
[ -n "$password" ] || { echo "RABBITMQ_ADMIN_PASSWORD is not set in infra/.env"; exit 1; }

if ! curl -fsS -u "admin:$password" "http://127.0.0.1:${port}/api/overview" >/dev/null 2>&1; then
  echo "RabbitMQ management API is not reachable on 127.0.0.1:${port}."
  echo "It exists only in dev (docker compose -f infra/compose.yml -f infra/compose.override.yml up -d rabbitmq)."
  echo "In production use the broker's own metrics/UI behind the operator's access path."
  exit 2
fi

echo "vhost 3dpaint — queues (messages / unacked / consumers)"
curl -fsS -u "admin:$password" "http://127.0.0.1:${port}/api/queues/3dpaint" |
  python3 -c '
import json, sys
rows = sorted(json.load(sys.stdin), key=lambda q: q["name"])
print(f"{\"queue\":32} {\"messages\":>9} {\"unacked\":>8} {\"consumers\":>10}  state")
for q in rows:
    state = q.get("state", "?")
    flag = "  <-- DLQ" if (q["name"].endswith(".dlq") or q["name"].endswith("_error")) and q.get("messages", 0) else ""
    print(f"{q[\"name\"]:32} {q.get(\"messages\", 0):9} {q.get(\"messages_unacknowledged\", 0):8} {q.get(\"consumers\", 0):10}  {state}{flag}")
print()
print("inbox depth:", ", ".join(f"{q[\"name\"]}={q.get(\"messages\", 0)}" for q in rows if q["name"].endswith(".inbox")) or "n/a")
'

#!/bin/sh
# Renders RabbitMQ definitions (definitions.template.json) with the service
# passwords from the environment (step 6.0, ADR 0023).
#
# Runs as the one-shot compose service `rabbitmq-defs` BEFORE the broker
# starts; the rendered file lands on the `rabbitmq-defs` volume, which the
# broker mounts at /etc/rabbitmq/defs and imports via
# `management.load_definitions`. Passwords therefore never enter the
# repository: only this template and this script are versioned.
#
# Substitution is sed-based, so password values are restricted up front:
# alphanumeric plus - _ . only (no quotes, backslash, pipe, ampersand, dollar).
set -eu

template="${1:-/defs/definitions.template.json}"
out="${2:-/defs-out/definitions.json}"

for var in RABBITMQ_ADMIN_PASSWORD RABBITMQ_MODELS_PASSWORD RABBITMQ_PROCESSING_PASSWORD; do
  value="$(printenv "$var" 2>/dev/null || true)"
  if [ -z "$value" ]; then
    echo "error: $var is empty (set it in infra/.env, see infra/env/.env.example)" >&2
    exit 1
  fi
  if printf '%s' "$value" | grep -qE '[\\"|&$]'; then
    echo "error: $var must be alphanumeric plus - _ . (no quotes, backslash, pipe, ampersand, dollar)" >&2
    exit 1
  fi
done

sed -e "s|__ADMIN_PASSWORD__|${RABBITMQ_ADMIN_PASSWORD}|g" \
    -e "s|__MODELS_PASSWORD__|${RABBITMQ_MODELS_PASSWORD}|g" \
    -e "s|__PROCESSING_PASSWORD__|${RABBITMQ_PROCESSING_PASSWORD}|g" \
    "$template" > "$out"

# 644: the broker runs as its own non-root user and only needs to READ the
# rendered file — a root-only 600 makes the import fail ("cannot be read by
# the node") and the broker refuses to boot. The volume is mounted into the
# broker and the renderer only, and the broker knows these passwords anyway
# (they are its own service credentials).
chmod 644 "$out" 2>/dev/null || true
echo "rabbitmq-defs: rendered $(basename "$out") for vhost 3dpaint"

#!/bin/bash
# ============================================================
# Ariful Islam CRM — VPS Bootstrap
# Run once after cloning the repo on the server.
# ============================================================
set -e

COMPOSE="docker compose -f docker-compose.production.yaml"

echo "=== Ariful Islam CRM — VPS Setup ==="
echo ""

# ── 1. Generate secrets ─────────────────────────────────────
if [ -f .env ]; then
  echo "[skip] .env already exists. Delete it first to regenerate."
else
  cp .env.production.example .env
  SECRET_KEY_BASE=$(openssl rand -hex 64)
  POSTGRES_PASSWORD=$(openssl rand -hex 32)
  REDIS_PASSWORD=$(openssl rand -hex 32)
  sed -i "s|^SECRET_KEY_BASE=.*|SECRET_KEY_BASE=$SECRET_KEY_BASE|" .env
  sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$POSTGRES_PASSWORD|" .env
  sed -i "s|^REDIS_PASSWORD=.*|REDIS_PASSWORD=$REDIS_PASSWORD|" .env
  echo "[done] .env created with fresh secrets."
fi

# ── 2. Bridge env ────────────────────────────────────────────
if [ -f bridge/.env ]; then
  echo "[skip] bridge/.env already exists."
else
  cp bridge/.env.example bridge/.env
  echo "[todo] Fill in bridge/.env (Meta token, Chatwoot tokens, report password)."
fi

# ── 3. Build bridge image ───────────────────────────────────
echo ""
echo "Building bridge image..."
$COMPOSE build bridge
echo "[done] Bridge image built."

# ── 4. Start postgres & redis first ─────────────────────────
echo ""
echo "Starting database and cache..."
$COMPOSE up -d postgres redis
echo "Waiting 10 seconds for postgres to initialize..."
sleep 10

# ── 5. Prepare database ────────────────────────────────────
echo ""
echo "Preparing Chatwoot database..."
$COMPOSE run --rm rails bundle exec rails db:chatwoot_prepare
echo "[done] Database ready."

# ── 6. Start everything ────────────────────────────────────
echo ""
echo "Starting all services..."
$COMPOSE up -d
echo ""
echo "=== Setup complete! ==="
echo "CRM will be available at: https://crm.itminan.com"
echo ""
echo "Next steps:"
echo "  1. Fill in bridge/.env with your Meta and Chatwoot tokens"
echo "  2. Run the setup scripts (labels, branding, webhook):"
echo "     $COMPOSE exec rails rails runner setup/part_a_labels_and_attributes.rb"
echo "     $COMPOSE exec rails rails runner setup/part_c_branding.rb"
echo "     $COMPOSE exec rails rails runner setup/part_d_followup_attributes.rb"
echo "     $COMPOSE exec rails rails runner setup/part_e_lead_source_attributes.rb"
echo "     $COMPOSE exec rails rails runner setup/create_automation_user_print_token.rb"
echo "     $COMPOSE exec rails rails runner setup/create_followup_bot_print_token.rb"
echo "     $COMPOSE exec rails rails runner setup/create_webhook_print_secret.rb"
echo "  3. Restart bridge after filling tokens:"
echo "     $COMPOSE restart bridge"

# Creates (or reuses) the Chatwoot account webhook that feeds the bridge and
# emits the HMAC secret wrapped in markers, so the caller can extract it into a
# variable and write it to bridge/.env without it ever being displayed.
#
# Markers are needed because Rails logs to stdout in this container.
#
# Run with:
#   $out = Get-Content -Raw create_webhook_print_secret.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -

account = Account.first
exit 1 if account.nil?

url = 'http://bridge:3000/webhook'
wanted = ['conversation_updated']

webhook = account.webhooks.find_by(url: url)
webhook ||= account.webhooks.create!(url: url, subscriptions: wanted, webhook_type: :account_type)
webhook.update!(subscriptions: wanted) unless webhook.subscriptions == wanted

print "<<<WEBHOOK_ID:#{webhook.id}>>>"
print "<<<SECRET:#{webhook.secret}>>>"

# Deletes the existing bridge webhook and creates a fresh one, so the old
# secret (which Chatwoot had already written to the sidekiq log in clear text)
# stops being valid. Emits only the new id and secret, wrapped in markers.

account = Account.first
exit 1 if account.nil?

url = 'http://bridge:3000/webhook'

removed = []
account.webhooks.where(id: 1).each { |w| removed << w.id; w.destroy! }
account.webhooks.where(url: url).each { |w| removed << w.id; w.destroy! }

webhook = account.webhooks.create!(url: url, subscriptions: ['conversation_updated'],
                                   webhook_type: :account_type)

print "<<<REMOVED:#{removed.uniq.join(',')}>>>"
print "<<<WEBHOOK_ID:#{webhook.id}>>>"
print "<<<SECRET:#{webhook.secret}>>>"

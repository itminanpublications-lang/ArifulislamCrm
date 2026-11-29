# Lists the account's webhooks WITHOUT revealing any secret - only its length.

account = Account.first
if account.nil?
  puts 'ERROR: no account'
  exit 1
end

if account.webhooks.empty?
  puts 'WEBHOOKS: none'
else
  account.webhooks.order(:id).each do |w|
    puts "WEBHOOK id=#{w.id} type=#{w.webhook_type} url=#{w.url} " \
         "subscriptions=#{w.subscriptions.inspect} secret_length=#{w.secret.to_s.length}"
  end
end
puts 'SHOW_WEBHOOKS_DONE'

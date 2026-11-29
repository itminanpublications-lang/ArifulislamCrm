# Read-only diagnosis of why a conversation_updated webhook may not be delivered.

account = Account.first
puts "ACCOUNT id=#{account.id} name=#{account.name.inspect}"

begin
  puts "api_and_webhooks_enabled? = #{account.api_and_webhooks_enabled?}"
rescue StandardError => e
  puts "api_and_webhooks_enabled? raised #{e.class}: #{e.message}"
end

begin
  puts "enabled_features = #{account.enabled_features.keys.sort.join(', ')}"
rescue StandardError => e
  puts "enabled_features raised #{e.class}"
end

account.webhooks.order(:id).each do |w|
  puts "WEBHOOK id=#{w.id} type=#{w.webhook_type} url=#{w.url} subs=#{w.subscriptions.inspect} secret_len=#{w.secret.to_s.length}"
end
puts "account_type webhooks = #{account.webhooks.account_type.count}"

conversation = Conversation.find_by(account_id: account.id)
if conversation
  puts "CONV id=#{conversation.id} label_list=#{conversation.label_list.inspect} cached=#{conversation.cached_label_list.inspect}"
  puts "list_of_keys = #{conversation.send(:list_of_keys).inspect}"
end

puts "Sidekiq queues: #{Sidekiq::Stats.new.queues.inspect}" rescue puts 'Sidekiq::Stats unavailable'
puts "Sidekiq processed=#{Sidekiq::Stats.new.processed} failed=#{Sidekiq::Stats.new.failed}" rescue nil
begin
  dead = Sidekiq::DeadSet.new.size
  retries = Sidekiq::RetrySet.new.size
  puts "Sidekiq retry_set=#{retries} dead_set=#{dead}"
  Sidekiq::RetrySet.new.first(5).each { |j| puts "RETRY #{j.klass} args=#{j.args.first.inspect} error=#{j['error_message']}" }
  Sidekiq::DeadSet.new.first(5).each { |j| puts "DEAD #{j.klass} error=#{j['error_message']}" }
rescue StandardError => e
  puts "Sidekiq sets unavailable: #{e.class}"
end
puts 'DIAGNOSE_DONE'

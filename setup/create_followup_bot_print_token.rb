# TASK 13 part 2: the agent bot that authors the reminder notes.
#
# Deliberately NOT connected to any inbox (no AgentBotInbox row). Connecting a
# bot to an inbox makes Chatwoot route incoming customer messages to the bot and
# can hold conversations in "pending"; we only need the bot as an identity to
# post private notes as.
#
# The token is printed ONCE between markers so the caller can capture it into
# bridge/.env without it being displayed. Idempotent: safe to re-run.

bot = AgentBot.find_or_initialize_by(account_id: 1, name: 'Follow-up Bot')
created = bot.new_record?
bot.description = 'Posts follow-up reminder notes. Not connected to any inbox.'
bot.bot_type = :webhook
bot.save!

puts "agent_bot: #{created ? 'CREATED' : 'already existed'} id=#{bot.id} name=#{bot.name.inspect}"
puts "inboxes_connected=#{bot.inboxes.count} (must be 0)"

token = bot.access_token&.token
if token.blank?
  puts 'ERROR: this bot has no access token'
  exit 1
end

puts "<<<BOTTOKEN:#{token}>>>"
puts 'FOLLOWUP_BOT_DONE'

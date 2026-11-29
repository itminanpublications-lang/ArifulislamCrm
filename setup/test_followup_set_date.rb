# TASK 13 test helper. Puts conversation 1 into the state the reminder job
# should act on, and prints what it did.
#
#   DATE     - the follow_up_date to set. "today" means today in Asia/Dhaka.
#   NOTE     - the follow_up_note text.
#   RESOLVE  - "1" to resolve the conversation first, so the reopen is visible.
#   ASSIGN   - a user id to assign, or "none" to clear the assignee.
#
# Read with ENV so the same script covers every test step.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

dhaka_today = Time.find_zone('Asia/Dhaka').today.to_s
wanted = ENV['DATE'].presence || 'today'
date = wanted == 'today' ? dhaka_today : wanted
note = ENV['NOTE'].presence || 'Ring the customer about the saree order.'

puts "dhaka_today=#{dhaka_today} setting follow_up_date=#{date}"

case ENV['ASSIGN']
when nil, ''
  # leave the assignee alone
when 'none'
  conversation.update!(assignee_id: nil)
  puts 'assignee: cleared'
else
  user = User.find(ENV['ASSIGN'].to_i)
  conversation.update!(assignee_id: user.id)
  puts "assignee: set to user #{user.id} (#{user.name})"
end

conversation.reload
conversation.custom_attributes = (conversation.custom_attributes || {}).merge(
  'follow_up_date' => date,
  'follow_up_note' => note
)
conversation.save!

if ENV['RESOLVE'] == '1'
  conversation.update!(status: :resolved)
  puts 'status: resolved'
end

conversation.reload
puts "conversation 1: display_id=#{conversation.display_id} status=#{conversation.status}"
puts "  assignee=#{conversation.assignee_id.inspect} (#{conversation.assignee&.name})"
puts "  labels=#{conversation.label_list.inspect}"
puts "  custom_attributes=#{conversation.custom_attributes.inspect}"
puts "  message_count=#{conversation.messages.count}"
puts 'SET_DATE_DONE'

# TASK 15 test helper for the sales ledger.
#
#   CONV   - conversation id (default 1)
#   LABELS - comma-separated label list to set, or "none" for an empty list
#   VALUE  - set the contact's order_value_bdt, or "clear" to remove it
#   ASSIGN - user id to assign, or "none" to clear the assignee
#
# Setting labels replaces the whole list, which is how Chatwoot's own
# update_labels behaves, and each change fires a conversation_updated webhook.

conversation = Conversation.find(ENV.fetch('CONV', '1').to_i)
contact = conversation.contact

case ENV['VALUE']
when nil, ''
  # leave it alone
when 'clear'
  contact.custom_attributes = (contact.custom_attributes || {}).except('order_value_bdt')
  contact.save!
  puts "order_value_bdt: cleared"
else
  contact.custom_attributes = (contact.custom_attributes || {}).merge('order_value_bdt' => ENV['VALUE'].to_i)
  contact.save!
  puts "order_value_bdt: #{ENV['VALUE']}"
end

case ENV['ASSIGN']
when nil, ''
  # leave it alone
when 'none'
  conversation.update!(assignee_id: nil)
  puts 'assignee: cleared'
else
  conversation.update!(assignee_id: ENV['ASSIGN'].to_i)
  puts "assignee: user #{ENV['ASSIGN']}"
end

if ENV['LABELS'].present?
  labels = ENV['LABELS'] == 'none' ? [] : ENV['LABELS'].split(',').map(&:strip)
  conversation.update!(label_list: labels)
  puts "labels: #{conversation.reload.label_list.inspect}"
end

conversation.reload
puts "conversation #{conversation.id}: assignee=#{conversation.assignee&.name.inspect} " \
     "value=#{(conversation.contact.custom_attributes || {})['order_value_bdt'].inspect} " \
     "lead_source=#{(conversation.contact.custom_attributes || {})['lead_source'].inspect}"
puts 'LABELS_SET'

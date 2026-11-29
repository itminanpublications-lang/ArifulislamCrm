# Test 2: add "confirmed" while the contact has no order_value_bdt.
# Expected: the bridge logs a warning, does not send, and does not record it.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

contact = conversation.contact
attributes = (contact.custom_attributes || {}).dup
attributes.delete('order_value_bdt')
contact.update!(custom_attributes: attributes)
puts "contact custom_attributes = #{contact.reload.custom_attributes.inspect}"

conversation.update!(label_list: conversation.label_list - ['confirmed'])
sleep 2
conversation.update!(label_list: (conversation.label_list + ['confirmed']).uniq)
puts "labels = #{conversation.reload.label_list.inspect}"
puts 'TEST2_DONE'

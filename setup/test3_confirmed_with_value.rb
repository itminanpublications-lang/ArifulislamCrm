# Test 3: set order_value_bdt = 2500, then re-add "confirmed".
# Expected: Purchase, value 2500, currency BDT.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

contact = conversation.contact
contact.update!(custom_attributes: (contact.custom_attributes || {}).merge('order_value_bdt' => 2500))
puts "order_value_bdt = #{contact.reload.custom_attributes['order_value_bdt'].inspect}"

conversation.update!(label_list: conversation.label_list - ['confirmed'])
sleep 2
conversation.update!(label_list: (conversation.label_list + ['confirmed']).uniq)
puts "labels = #{conversation.reload.label_list.inspect}"
puts 'TEST3_DONE'

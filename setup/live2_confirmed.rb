# Live test 2: add "confirmed" on top of "order". The bridge should send a
# Purchase for the new label and skip "order", which it already recorded.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

contact = conversation.contact
puts "order_value_bdt = #{(contact.custom_attributes || {})['order_value_bdt'].inspect}"
puts "labels before   = #{conversation.label_list.inspect}"

conversation.update!(label_list: (conversation.label_list + ['confirmed']).uniq)
puts "labels after    = #{conversation.reload.label_list.inspect}"
puts 'LIVE2_DONE'

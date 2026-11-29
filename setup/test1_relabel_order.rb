# Test 1: remove the "order" label from conversation 1, then add it back.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

puts "labels before = #{conversation.label_list.inspect}"

conversation.update!(label_list: conversation.label_list - ['order'])
puts "after remove   = #{conversation.reload.label_list.inspect}"

sleep 3

conversation.update!(label_list: (conversation.label_list + ['order']).uniq)
puts "after add      = #{conversation.reload.label_list.inspect}"
puts 'TEST1_DONE'

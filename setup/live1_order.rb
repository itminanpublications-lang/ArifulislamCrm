# Live test 1: clear conversation 1's labels, then add "order" on its own so
# the Lead event is the only thing the bridge has to send.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

puts "labels at start = #{conversation.label_list.inspect}"

conversation.update!(label_list: [])
puts "cleared         = #{conversation.reload.label_list.inspect}"

sleep 4

conversation.update!(label_list: ['order'])
puts "added order     = #{conversation.reload.label_list.inspect}"
puts 'LIVE1_DONE'

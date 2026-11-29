# TASK 13 test helper. Reads back what the reminder job did to conversation 1:
# status, labels, the last private note with its sender, and the notification
# and participant rows a mention creates. Changes nothing.

conversation = Conversation.find_by(id: 1)
if conversation.nil?
  puts 'ERROR: conversation 1 not found'
  exit 1
end

puts "conversation 1: display_id=#{conversation.display_id} status=#{conversation.status}"
puts "  snoozed_until=#{conversation.snoozed_until.inspect}"
puts "  assignee=#{conversation.assignee_id.inspect} (#{conversation.assignee&.name})"
puts "  labels=#{conversation.label_list.inspect}"
puts "  custom_attributes=#{conversation.custom_attributes.inspect}"
puts "  message_count=#{conversation.messages.count}"

puts '--- private notes, newest first ---'
notes = conversation.messages.where(private: true).order(id: :desc).limit(3)
if notes.empty?
  puts '  (none)'
else
  notes.each do |m|
    puts "  id=#{m.id} private=#{m.private} type=#{m.message_type} " \
         "sender=#{m.sender_type}##{m.sender_id} (#{m.sender&.try(:name)}) created=#{m.created_at.iso8601}"
    puts '  content >>>'
    m.content.to_s.each_line { |line| puts "    #{line.chomp}" }
    puts '  <<<'
  end
end

puts '--- participants ---'
if conversation.conversation_participants.empty?
  puts '  (none)'
else
  conversation.conversation_participants.each do |p|
    puts "  user_id=#{p.user_id} (#{p.user&.name})"
  end
end

puts '--- conversation_mention notifications ---'
notifications = Notification.where(
  account_id: conversation.account_id,
  notification_type: 'conversation_mention',
  primary_actor_type: 'Conversation',
  primary_actor_id: conversation.id
).order(id: :desc).limit(5)
if notifications.empty?
  puts '  (none)'
else
  notifications.each do |n|
    puts "  id=#{n.id} user_id=#{n.user_id} (#{n.user&.name}) " \
         "secondary=#{n.secondary_actor_type}##{n.secondary_actor_id} created=#{n.created_at.iso8601}"
  end
end

puts 'SHOW_STATE_DONE'

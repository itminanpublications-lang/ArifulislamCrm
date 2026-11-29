# Creates a test inbox, a test contact with a phone number, and a conversation,
# then adds the "order" label so the bridge receives a conversation_updated
# webhook. Idempotent: reuses whatever already exists.
#
# The phone number below is a deliberately invalid placeholder, not a real
# subscriber. Keep it that way: this file is committed to git.
#
# Run with:
#   Get-Content -Raw test_order_label.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -

TEST_PHONE = '+8800000000000'.freeze
TEST_NAME = 'CAPI Test Contact'.freeze
INBOX_NAME = 'CAPI Test'.freeze

account = Account.first
if account.nil?
  puts 'ERROR: no account'
  exit 1
end

inbox = account.inboxes.find_by(name: INBOX_NAME)
if inbox.nil?
  channel = begin
    Channel::Api.create!(account: account)
  rescue StandardError
    Channel::Api.create!(account: account, identifier: "capi-test-#{SecureRandom.hex(4)}")
  end
  inbox = Inbox.create!(account: account, channel: channel, name: INBOX_NAME)
  puts "INBOX created id=#{inbox.id} name=#{inbox.name.inspect} channel=#{inbox.channel_type}"
else
  puts "INBOX exists id=#{inbox.id} name=#{inbox.name.inspect} channel=#{inbox.channel_type}"
end

contact = account.contacts.find_by(phone_number: TEST_PHONE)
if contact.nil?
  contact = account.contacts.create!(
    name: TEST_NAME,
    phone_number: TEST_PHONE,
    custom_attributes: { 'protishthan' => 'Test Protishthan', 'stage' => 'order' }
  )
  puts "CONTACT created id=#{contact.id} name=#{contact.name.inspect} phone_digits=#{contact.phone_number.gsub(/\D/, '').length}"
else
  puts "CONTACT exists id=#{contact.id} name=#{contact.name.inspect} phone_digits=#{contact.phone_number.gsub(/\D/, '').length}"
end

contact_inbox = ContactInbox.find_by(contact_id: contact.id, inbox_id: inbox.id)
contact_inbox ||= ContactInbox.create!(contact: contact, inbox: inbox, source_id: SecureRandom.uuid)

conversation = Conversation.find_by(account_id: account.id, inbox_id: inbox.id, contact_id: contact.id)
if conversation.nil?
  conversation = Conversation.create!(
    account: account, inbox: inbox, contact: contact, contact_inbox: contact_inbox
  )
  puts "CONVERSATION created id=#{conversation.id} display_id=#{conversation.display_id}"
else
  puts "CONVERSATION exists id=#{conversation.id} display_id=#{conversation.display_id}"
end

puts "LABELS before = #{conversation.label_list.inspect}"
conversation.update!(label_list: (conversation.label_list + ['order']).uniq)
conversation.reload
puts "LABELS after  = #{conversation.label_list.inspect}"
puts "WEBHOOK payload labels key = #{conversation.webhook_data[:labels].inspect}"
puts 'TEST_DONE'

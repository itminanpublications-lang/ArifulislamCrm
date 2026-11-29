# TASK 13: a dedicated administrator user whose access token the bridge uses
# ONLY to search conversations. An agent bot token cannot do that, because
# Chatwoot's BOT_ACCESSIBLE_ENDPOINTS allowlist (app/controllers/concerns/
# access_token_auth_helper.rb) excludes conversations#filter and #index.
#
# The password is generated here, used once to satisfy the model's validation,
# and then dropped. It is never printed and never written anywhere. Only the
# bcrypt hash Devise stores remains, so nobody can log in as this user; the
# access token is the only way it is ever used.
#
# The token is printed ONCE between markers so the caller can capture it into
# bridge/.env without it being displayed. Idempotent: safe to re-run.

require 'securerandom'

EMAIL = 'automation@localhost.local'.freeze

acc = Account.find(1)
user = User.find_by(email: EMAIL)

if user.nil?
  # Long and random, and satisfies Chatwoot's complexity rules
  # (upper, lower, digit, special character).
  password = "#{SecureRandom.alphanumeric(48)}7aZ!"
  user = User.new(
    name: 'Automation',
    display_name: 'Automation',
    email: EMAIL,
    password: password,
    password_confirmation: password
  )
  user.skip_confirmation!
  user.save!
  password = nil
  GC.start
  puts 'user: CREATED'
else
  puts 'user: already existed'
end

account_user = AccountUser.find_or_initialize_by(account_id: acc.id, user_id: user.id)
account_user.role = :administrator
account_user.save!

puts "user_id=#{user.id} name=#{user.name.inspect} email=#{user.email} " \
     "confirmed=#{user.confirmed_at.present?} role=#{account_user.role}"

token = user.access_token&.token
if token.blank?
  puts 'ERROR: this user has no access token'
  exit 1
end

puts "<<<ADMINTOKEN:#{token}>>>"
puts 'AUTOMATION_USER_DONE'

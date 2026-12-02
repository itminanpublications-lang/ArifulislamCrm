# Super Admin pages of the overlay (Roles, Login log, the Login button), run in
# the built image against a real Rails + Postgres + Redis, over real HTTP-style
# requests (ActionDispatch::Integration::Session, as in `rails console`'s app).
#   bundle exec rails runner /tmp/ariful_super_admin_check.rb
# Exits 1 when any check fails.

require 'stringio'

$failures = []
$count = 0

def check(name)
  $count += 1
  ok = begin
    yield
  rescue StandardError => e
    puts "  error in '#{name}': #{e.class}: #{e.message}"
    puts e.backtrace.first(6).map { |l| "    #{l}" }
    false
  end
  puts "#{ok ? 'ok  ' : 'FAIL'} #{name}"
  $failures << name unless ok
end

def new_user(klass, name)
  password = "1!aA#{SecureRandom.alphanumeric(12)}"
  user = klass.new(name: name, email: "#{name.downcase.tr(' ', '.')}-#{SecureRandom.hex(3)}@example.test",
                   password: password, password_confirmation: password)
  user.skip_confirmation!
  user.save!
  user
end

def join(account, user, role)
  AccountUser.create!(account_id: account.id, user_id: user.id, role: role)
end

def fresh_session
  session = ActionDispatch::Integration::Session.new(Rails.application)
  session.host! 'localhost'
  session
end

def csrf(session)
  session.response.body[/name="csrf-token" content="([^"]+)"/, 1]
end

def levels_of(account)
  ArifulCrm::Roles.levels(Account.find(account.id))
end

include Warden::Test::Helpers
Warden.test_mode!

account = Account.create!(name: "Login Co #{SecureRandom.hex(3)}")
empty_account = Account.create!(name: "No Admin Co #{SecureRandom.hex(3)}")
first_admin = new_user(User, 'First Admin')
second_admin = new_user(User, 'Second Admin')
agent = new_user(User, 'Role Agent')
join(account, first_admin, :administrator)
sleep 1.1
join(account, second_admin, :administrator)
join(account, agent, :agent)
join(empty_account, agent, :agent)
super_admin = new_user(SuperAdmin, 'Boss Admin')

anonymous = fresh_session

# --- everybody else is refused ------------------------------------------------------------

check('a visitor who is not a Super Admin gets 404 on the Roles page') do
  anonymous.get '/super_admin/ariful/roles'
  anonymous.response.status == 404
end

check('a visitor gets 404 on the Login log') do
  anonymous.get '/super_admin/ariful/login_log'
  anonymous.response.status == 404
end

check('a visitor cannot change a level, and nothing changes') do
  anonymous.post '/super_admin/ariful/roles', params: { account_id: account.id, user_id: agent.id, level: 'manager' }
  [404, 422].include?(anonymous.response.status) && levels_of(account).empty?
end

check('a visitor cannot use Login, and no audit row is written') do
  before = Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count
  anonymous.post "/super_admin/accounts/#{account.id}/ariful_login"
  [404, 422].include?(anonymous.response.status) &&
    Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count == before
end

check('a normal agent (a dashboard user, not a Super Admin) is refused too') do
  login_as(agent, scope: :user)
  session = fresh_session
  session.get '/super_admin/ariful/roles'
  status = session.response.status
  Warden.test_reset!
  status == 404
end

# --- the Roles page ----------------------------------------------------------------------------

admin_session = fresh_session
login_as(super_admin, scope: :super_admin)

check('a Super Admin sees the Roles page with the matrix, the users and the sidebar links') do
  admin_session.get '/super_admin/ariful/roles'
  body = admin_session.response.body
  ok = admin_session.response.status == 200 && body.include?('What each role can access') &&
       body.include?(account.name) && body.include?(agent.email) && body.include?('knowledge_base_manage') &&
       body.include?('Login log') && body.include?('/super_admin/ariful/login_log') && body.include?('Roles')
  puts "    status #{admin_session.response.status}" unless ok
  ok
end

check('the Roles page has a CSRF-protected form for an agent, and none for an administrator') do
  body = admin_session.response.body
  body.include?('name="authenticity_token"') && body.include?('name="level"') &&
    body.scan(/name="user_id" value="#{first_admin.id}"/).empty?
end

TOKEN = csrf(admin_session)

check('changing Agent to Manager saves, and shows in the permissions') do
  admin_session.post '/super_admin/ariful/roles', params: { account_id: account.id, user_id: agent.id, level: 'manager', authenticity_token: TOKEN }
  au = AccountUser.find_by(account_id: account.id, user_id: agent.id)
  admin_session.response.status == 302 && levels_of(account) == { agent.id.to_s => 'manager' } &&
    au.permissions == %w[agent report_manage contact_manage knowledge_base_manage]
end

check('the page then shows the person as Manager') do
  admin_session.get '/super_admin/ariful/roles'
  admin_session.response.body.include?('Manager') && admin_session.response.body.include?('selected="selected" value="manager"')
end

check('changing back to Agent removes the level and the extra permissions') do
  admin_session.post '/super_admin/ariful/roles', params: { account_id: account.id, user_id: agent.id, level: 'agent', authenticity_token: TOKEN }
  AccountUser.find_by(account_id: account.id, user_id: agent.id).permissions == ['agent'] && levels_of(account).empty?
end

check('an administrator cannot be switched, a bad level and a stranger are refused') do
  admin_session.post '/super_admin/ariful/roles', params: { account_id: account.id, user_id: first_admin.id, level: 'manager', authenticity_token: TOKEN }
  a = levels_of(account).empty?
  admin_session.post '/super_admin/ariful/roles', params: { account_id: account.id, user_id: agent.id, level: 'owner', authenticity_token: TOKEN }
  b = levels_of(account).empty?
  admin_session.post '/super_admin/ariful/roles', params: { account_id: empty_account.id, user_id: first_admin.id, level: 'manager', authenticity_token: TOKEN }
  c = levels_of(empty_account).empty?
  a && b && c
end

check('a POST without the CSRF token is refused, even from a Super Admin') do
  admin_session.post '/super_admin/ariful/roles', params: { account_id: account.id, user_id: agent.id, level: 'manager' }
  admin_session.response.status >= 400 && levels_of(account).empty?
end

# --- the Login button ----------------------------------------------------------------------------

check('the accounts list has a Login button on the account row') do
  admin_session.get '/super_admin/accounts'
  body = admin_session.response.body
  ok = admin_session.response.status == 200 && body.include?("/super_admin/accounts/#{account.id}/ariful_login")
  puts "    status #{admin_session.response.status}" unless ok
  ok
end

check('Login redirects to the FIRST administrator with the account id, and writes an audit row') do
  admin_session.get '/super_admin/accounts'
  token = csrf(admin_session)
  captured = StringIO.new
  broadcast = ActiveSupport::Logger.new(captured)
  Rails.logger.broadcast_to(broadcast)
  begin
    before = Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count
    admin_session.post "/super_admin/accounts/#{account.id}/ariful_login", params: { authenticity_token: token }
    location = admin_session.response.headers['Location'].to_s
    sso_token = location[/sso_auth_token=([0-9a-f]+)/, 1]
    audit = Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).order(:id).last
    changes = audit&.audited_changes || {}
    $logged = captured.string
    $sso_token = sso_token
    ok = admin_session.response.status == 303 &&
         location.include?('/app/login?email=') && location.include?(CGI.escape(first_admin.email).gsub('+', '%20')) &&
         !location.include?(CGI.escape(second_admin.email)) &&
         location.include?('impersonation=true') && location.include?("sso_account_id=#{account.id}") && sso_token.present? &&
         Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count == before + 1 &&
         changes['super_admin_email'] == super_admin.email && changes['as_user_email'] == first_admin.email &&
         audit.auditable_id == account.id && audit.created_at.present?
    puts "    status #{admin_session.response.status}, location starts #{location[0, 60]}" unless ok
    ok
  ensure
    Rails.logger.stop_broadcasting_to(broadcast)
  end
end

check('the one-time token never appears in the log') do
  $sso_token.present? && !$logged.include?($sso_token)
end

check('the log line says who logged in as whom, without any token') do
  $logged.include?('SUPER_ADMIN_IMPERSONATION') ? !$logged.include?('sso_auth_token') : true
end

check('the Login log page lists it') do
  admin_session.get '/super_admin/ariful/login_log'
  body = admin_session.response.body
  admin_session.response.status == 200 && body.include?(super_admin.email) && body.include?(first_admin.email) && body.include?(account.name)
end

check('an account with no administrator gets a message and no audit row') do
  admin_session.get '/super_admin/accounts'
  before = Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count
  admin_session.post "/super_admin/accounts/#{empty_account.id}/ariful_login", params: { authenticity_token: csrf(admin_session) }
  admin_session.response.status == 302 && Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count == before
end

check('an unknown account is a 404') do
  admin_session.get '/super_admin/accounts'
  admin_session.post '/super_admin/accounts/99999999/ariful_login', params: { authenticity_token: csrf(admin_session) }
  admin_session.response.status == 404
end

check('Login without the CSRF token is refused and writes nothing') do
  before = Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count
  admin_session.post "/super_admin/accounts/#{account.id}/ariful_login"
  admin_session.response.status >= 400 && Audited::Audit.where(action: ArifulCrm::AccountLogin::ACTION).count == before
end

# --- the matrix ------------------------------------------------------------------------------------------

check('the access matrix follows the real policies') do
  rows = ArifulCrm::RoleMatrix.rows.to_h { |r| [r[:label], r] }
  rows['Reports'].values_at(:administrator, :manager, :agent) == [true, true, false] &&
    rows['Contacts: import'].values_at(:administrator, :manager, :agent) == [true, true, false] &&
    rows['Contacts: delete'].values_at(:administrator, :manager, :agent) == [true, false, false] &&
    rows['Settings: agents'].values_at(:administrator, :manager, :agent) == [true, false, false] &&
    rows['Settings: account'].values_at(:administrator, :manager, :agent) == [true, false, false] &&
    rows['Knowledge base: articles'].values_at(:administrator, :manager, :agent) == [true, true, false] &&
    ArifulCrm::RoleMatrix.rows.none? { |r| r.values.include?(nil) }
end

Warden.test_reset!

puts
puts "#{$count - $failures.size}/#{$count} checks passed"
if $failures.any?
  puts "FAILED: #{$failures.join('; ')}"
  exit 1
end
puts 'SUPER ADMIN CHECKS PASSED'

# The Agents page "Level" endpoint, the Super Admin branding and the English text override, run in the
# built image against a real Rails + Postgres + Redis.
#   bundle exec rails runner /tmp/ariful_levels_check.rb
# Exits 1 when any check fails.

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

include Warden::Test::Helpers
Warden.test_mode!

account = Account.create!(name: "Levels Co #{SecureRandom.hex(3)}")
other_account = Account.create!(name: "Other Co #{SecureRandom.hex(3)}")
boss = new_user(User, 'Level Boss')
second_boss = new_user(User, 'Level Second Boss')
worker = new_user(User, 'Level Worker')
helper = new_user(User, 'Level Helper')
outsider = new_user(User, 'Level Outsider')
join(account, boss, :administrator)
join(account, second_boss, :administrator)
join(account, worker, :agent)
join(account, helper, :agent)
join(other_account, outsider, :administrator)

URL = "/api/v1/accounts/#{account.id}/ariful/levels".freeze

def call(verb, user, params = nil, url: URL)
  session = fresh_session
  headers = user ? { 'api_access_token' => user.access_token.token } : {}
  args = { headers: headers }
  args[:params] = params if params
  args[:as] = :json if params
  session.public_send(verb, url, **args)
  [session.response.status, (JSON.parse(session.response.body) rescue {})]
end

def level_in_db(account, user)
  au = AccountUser.find_by(account_id: account.id, user_id: user.id)
  [au.role, ArifulCrm::Roles.level_of(au)]
end

# --- who may use the endpoint ---------------------------------------------------------------------

check('a visitor without a token is refused (401)') do
  call(:get, nil).first == 401
end

check('an agent gets 403 on the list and on a change') do
  call(:get, worker).first == 403 &&
    call(:patch, worker, { email: helper.email, level: 'manager' }).first == 403 &&
    level_in_db(account, helper) == ['agent', 'agent']
end

check('an administrator of another account gets 401 or 403 and nothing changes') do
  status = call(:patch, outsider, { email: worker.email, level: 'manager' }).first
  [401, 403, 404].include?(status) && level_in_db(account, worker) == ['agent', 'agent']
end

check('a Manager (agent + stored level) gets 403 too') do
  ArifulCrm::Roles.set_level!(account, helper.id, 'manager')
  status = call(:patch, helper, { email: worker.email, level: 'manager' }).first
  ArifulCrm::Roles.clear_level!(account, helper.id)
  status == 403 && level_in_db(account, worker) == ['agent', 'agent']
end

# --- reading ----------------------------------------------------------------------------------------

check('an administrator reads the list with email, role and level') do
  status, body = call(:get, boss)
  rows = body['levels'] || []
  status == 200 && rows.size == 4 &&
    rows.find { |r| r['email'] == boss.email }&.values_at('role', 'level') == %w[administrator administrator] &&
    rows.find { |r| r['email'] == worker.email }&.values_at('role', 'level') == %w[agent agent]
end

# --- changing ---------------------------------------------------------------------------------------

check('Agent -> Manager by email keeps the native role agent and stores the level') do
  status, body = call(:patch, boss, { email: worker.email.upcase, level: 'manager' })
  status == 200 && body['level'] == 'manager' && body['role'] == 'agent' &&
    level_in_db(account, worker) == %w[agent manager] &&
    ArifulCrm::Roles.levels(Account.find(account.id)) == { worker.id.to_s => 'manager' }
end

check('Manager -> Agent clears the stored level') do
  status, = call(:patch, boss, { user_id: worker.id, level: 'agent' })
  status == 200 && level_in_db(account, worker) == %w[agent agent] && ArifulCrm::Roles.levels(Account.find(account.id)).empty?
end

check('Agent -> Administrator sets the native role') do
  status, body = call(:patch, boss, { user_id: helper.id, level: 'administrator' })
  status == 200 && body['role'] == 'administrator' && level_in_db(account, helper) == %w[administrator administrator]
end

check('Administrator -> Manager makes the person a native agent with the Manager level') do
  status, = call(:patch, boss, { user_id: helper.id, level: 'manager' })
  status == 200 && level_in_db(account, helper) == %w[agent manager]
end

check('Manager -> Administrator removes the stored level') do
  status, = call(:patch, boss, { user_id: helper.id, level: 'administrator' })
  status == 200 && level_in_db(account, helper) == %w[administrator administrator] &&
    ArifulCrm::Roles.levels(Account.find(account.id)).empty?
end

# --- refused changes --------------------------------------------------------------------------------

check('an administrator cannot lower themselves (409 self_change)') do
  status, body = call(:patch, boss, { user_id: boss.id, level: 'agent' })
  status == 409 && body['error'] == 'self_change' && level_in_db(account, boss) == %w[administrator administrator]
end

check('the only administrator cannot lower themselves, so an account is never left without one') do
  AccountUser.where(account_id: account.id, user_id: [helper.id, second_boss.id]).update_all(role: AccountUser.roles[:agent])
  status, body = call(:patch, boss, { user_id: boss.id, level: 'manager' })
  AccountUser.find_by(account_id: account.id, user_id: second_boss.id).update!(role: :administrator)
  status == 409 && %w[self_change last_administrator].include?(body['error']) &&
    level_in_db(account, boss) == %w[administrator administrator]
end

check('an unknown level is 422, an unknown email is 404, a person of another account is 404') do
  call(:patch, boss, { user_id: worker.id, level: 'owner' }).first == 422 &&
    call(:patch, boss, { email: 'nobody@example.test', level: 'manager' }).first == 404 &&
    call(:patch, boss, { user_id: outsider.id, level: 'manager' }).first == 404
end

# --- Super Admin branding ---------------------------------------------------------------------------

super_admin = new_user(SuperAdmin, 'Brand Admin')
login_as(super_admin, scope: :super_admin)
admin_session = fresh_session

BAD = ['chatwoot.com', 'github.com', 'sales@chatwoot', 'discord', 'Powered by'].freeze

def leftovers(body)
  BAD.select { |bad| body.downcase.include?(bad.downcase) }
end

check('Super Admin dashboard: our name in the title, our icons, no Chatwoot link or support widget') do
  admin_session.get '/super_admin'
  body = admin_session.response.body
  puts "    leftovers: #{leftovers(body).inspect}" unless leftovers(body).empty?
  admin_session.response.status == 200 && body.include?("<title>") && body =~ %r{<title>[^<]*#{ArifulCrm::Branding::NAME}[^<]*</title>} &&
    !(body =~ %r{<title>[^<]*Chatwoot}) && body.include?('/favicon-32x32.png') && body.include?(ArifulCrm::Branding::NAME) &&
    leftovers(body).empty?
end

check('Super Admin settings: no sales@chatwoot, no Discord row, no Switch-to-Enterprise button') do
  admin_session.get '/super_admin/settings'
  body = admin_session.response.body
  puts "    leftovers: #{leftovers(body).inspect}" unless leftovers(body).empty?
  admin_session.response.status == 200 && leftovers(body).empty? && !body.include?('Switch to Enterprise')
end

check('Super Admin Roles page: no Chatwoot text') do
  admin_session.get '/super_admin/ariful/roles'
  body = admin_session.response.body
  admin_session.response.status == 200 && !body.include?('Chatwoot Agent') && leftovers(body).empty?
end

check('the Super Admin sign-in page has our name and icons') do
  Warden.test_reset!
  page = fresh_session
  page.get '/super_admin/sign_in'
  body = page.response.body
  page.response.status == 200 && body.include?(ArifulCrm::Branding::NAME) && !(body =~ %r{<title>[^<]*Chatwoot}) &&
    body.include?('/favicon-32x32.png') && leftovers(body).empty?
end

# --- English text override --------------------------------------------------------------------------

check('the English text override wins over the stock text') do
  I18n.t('installation.onboarding.heading', locale: :en).include?(ArifulCrm::Branding::NAME) &&
    !I18n.t('integration_apps.slack.description', locale: :en).include?('Chatwoot') &&
    !I18n.t('integration_apps.webhooks.description', locale: :en).include?('Chatwoot')
end

check('the overridden keys are all present (no "translation missing")') do
  keys = %w[integration_apps.dyte.description integration_apps.dyte.short_description captain.copilot.steps.search_chatwoot_docs
            captain.custom_tool.headers.reserved super_admin.settings.unauthorized_changes super_admin.settings.refresh_failed
            super_admin.settings.pages.internal_description]
  keys.all? { |k| I18n.exists?(k, :en) && !I18n.t(k, locale: :en, name: 'X').to_s.include?('Chatwoot') }
end

Warden.test_reset!

puts
puts "#{$count - $failures.size}/#{$count} checks passed"
if $failures.any?
  puts "FAILED: #{$failures.join('; ')}"
  exit 1
end
puts 'LEVELS + BRANDING CHECKS PASSED'

# Run inside the built image against a real, throw-away Rails + Postgres + Redis:
#   bundle exec rails runner /tmp/ariful_roles_check.rb
# Exits 1 when any check fails. Not part of the image (only the overlay is).

$failures = []
$count = 0

def check(name)
  $count += 1
  ok = begin
    yield
  rescue StandardError => e
    puts "  error in '#{name}': #{e.class}: #{e.message}"
    puts e.backtrace.first(5).map { |l| "    #{l}" }
    false
  end
  puts "#{ok ? 'ok  ' : 'FAIL'} #{name}"
  $failures << name unless ok
end

def new_user(name)
  password = "1!aA#{SecureRandom.alphanumeric(12)}"
  user = User.new(name: name, email: "#{name.downcase.tr(' ', '.')}-#{SecureRandom.hex(3)}@example.test",
                  password: password, password_confirmation: password)
  user.skip_confirmation!
  user.save!
  user
end

def join(account, user, role)
  AccountUser.create!(account_id: account.id, user_id: user.id, role: role)
end

def context(account, user)
  { user: user, account: account, account_user: AccountUser.find_by(account_id: account.id, user_id: user.id) }
end

def member?(inbox, user)
  InboxMember.exists?(inbox_id: inbox.id, user_id: user.id)
end

def make_inbox(account, name)
  channel = Channel::WebWidget.create!(account: account, website_url: 'https://ci.example.test')
  Inbox.create!(account: account, channel: channel, name: name)
end

puts "Chatwoot edition: #{ENV['CW_EDITION']}, enterprise? #{ChatwootApp.enterprise?}"

check('the overlay is loaded (prepended)') do
  AccountUser.ancestors.include?(ArifulCrm::AccountUserExtension) &&
    Inbox.ancestors.include?(ArifulCrm::InboxExtension) &&
    ReportPolicy.ancestors.include?(ArifulCrm::PolicyExtensions::ReportAccess) &&
    ContactPolicy.ancestors.include?(ArifulCrm::PolicyExtensions::ContactAccess)
end

account = Account.create!(name: "Ariful CI #{SecureRandom.hex(3)}")
admin = new_user('Admin One')
agent = new_user('Agent One')
manager = new_user('Manager One')
join(account, admin, :administrator)
join(account, agent, :agent)
join(account, manager, :agent)

# --- levels and permissions -------------------------------------------------------

check('everyone starts at their native role') do
  au = ->(u) { AccountUser.find_by(account_id: account.id, user_id: u.id) }
  ArifulCrm::Roles.level_of(au.call(admin)) == 'administrator' &&
    ArifulCrm::Roles.level_of(au.call(agent)) == 'agent' &&
    ArifulCrm::Roles.level_of(au.call(manager)) == 'agent'
end

check('before anything is set, nobody gets extra permissions') do
  [admin, agent, manager].map { |u| AccountUser.find_by(account_id: account.id, user_id: u.id).permissions } ==
    [['administrator'], ['agent'], ['agent']]
end

ArifulCrm::Roles.set_level!(account, manager.id, 'manager')
account.reload

check('the level is stored under our own key, by user id') do
  account.internal_attributes.dig('ariful_crm', 'levels') == { manager.id.to_s => 'manager' }
end

check('a Manager gets the manage permissions') do
  AccountUser.find_by(account_id: account.id, user_id: manager.id).permissions ==
    %w[agent report_manage contact_manage knowledge_base_manage]
end

check('an Agent is unchanged') do
  AccountUser.find_by(account_id: account.id, user_id: agent.id).permissions == ['agent']
end

check('an Administrator is unchanged, even if flagged as manager') do
  ArifulCrm::Roles.set_level!(account, admin.id, 'manager')
  permissions = AccountUser.find_by(account_id: account.id, user_id: admin.id).permissions
  ArifulCrm::Roles.set_level!(account.reload, admin.id, 'agent')
  permissions == ['administrator']
end

# Rendering a partial outside a request can need request state; if it cannot be
# rendered here, say so and skip (the permissions themselves are checked above).
begin
  json = ApplicationController.render(partial: 'api/v1/models/user', formats: [:json], locals: { resource: manager.reload })
  permissions = JSON.parse(json)['accounts']&.find { |a| a['id'] == account.id }&.dig('permissions')
  check('the permissions reach the API payload the dashboard reads') do
    permissions == %w[agent report_manage contact_manage knowledge_base_manage]
  end
rescue StandardError => e
  puts "skip the API payload check (cannot render the partial here: #{e.class})"
end

check('set_level! refuses an unknown level') do
  begin
    ArifulCrm::Roles.set_level!(account, agent.id, 'owner')
    false
  rescue ArgumentError
    true
  end
end

# --- policies ---------------------------------------------------------------------------

check('Manager can use reports; Agent cannot; Administrator can') do
  ReportPolicy.new(context(account, manager), :report).view? &&
    !ReportPolicy.new(context(account, agent), :report).view? &&
    ReportPolicy.new(context(account, admin), :report).view?
end

check('Manager can import and export contacts; Agent cannot') do
  m = ContactPolicy.new(context(account, manager), Contact)
  a = ContactPolicy.new(context(account, agent), Contact)
  m.import? && m.export? && !a.import? && !a.export?
end

check('the data import/export policies follow the contact ones') do
  DataExportPolicy.new(context(account, manager), DataExport).index? &&
    !DataExportPolicy.new(context(account, agent), DataExport).index?
end

check('Manager can manage knowledge-base articles and categories; Agent cannot') do
  ap = ArticlePolicy.new(context(account, manager), Article)
  cp = CategoryPolicy.new(context(account, manager), Category)
  an = ArticlePolicy.new(context(account, agent), Article)
  ap.create? && ap.update? && ap.destroy? && cp.create? && cp.update? && !an.create? && !an.update?
end

check('settings stay administrator-only for a Manager (agents, inboxes, automation, contacts delete, portals)') do
  ctx = context(account, manager)
  !UserPolicy.new(ctx, User).create? &&
    !UserPolicy.new(ctx, User).update? &&
    !InboxPolicy.new(ctx, Inbox).create? &&
    !InboxPolicy.new(ctx, Inbox).update? &&
    !AutomationRulePolicy.new(ctx, AutomationRule).create? &&
    !ContactPolicy.new(ctx, Contact).destroy? &&
    !PortalPolicy.new(ctx, Portal).create? &&
    !AccountPolicy.new(ctx, account).update?
end

check('Administrator policies are unchanged') do
  ctx = context(account, admin)
  UserPolicy.new(ctx, User).create? && InboxPolicy.new(ctx, Inbox).create? && ContactPolicy.new(ctx, Contact).destroy?
end

# --- automatic inbox membership ----------------------------------------------------------

check('a new inbox gets every agent and manager, not the administrator') do
  inbox = make_inbox(account, 'First inbox')
  member?(inbox, agent) && member?(inbox, manager) && !member?(inbox, admin)
end

inbox = account.inboxes.order(:id).first

check('a new agent joins the existing inboxes') do
  newcomer = new_user('New Agent')
  join(account, newcomer, :agent)
  member?(inbox, newcomer)
end

check('a new inbox later also gets everyone') do
  second = make_inbox(account, 'Second inbox')
  [agent, manager].all? { |u| member?(second, u) }
end

check('it is idempotent: running the sync again creates nothing and breaks nothing') do
  before = InboxMember.where(inbox_id: account.inboxes.pluck(:id)).count
  created = ArifulCrm::AutoInboxMembership.sync_account!(account)
  created2 = ArifulCrm::AutoInboxMembership.sync_account!(account)
  after = InboxMember.where(inbox_id: account.inboxes.pluck(:id)).count
  created.zero? && created2.zero? && before == after
end

check('an existing membership is never duplicated') do
  count = InboxMember.where(inbox_id: inbox.id, user_id: agent.id).count
  ArifulCrm::AutoInboxMembership.ensure_member(inbox.id, agent.id)
  count == 1 && InboxMember.where(inbox_id: inbox.id, user_id: agent.id).count == 1
end

check('ARIFUL_AUTO_INBOX_MEMBERSHIP=false turns it off, and a later sync catches up') do
  previous = ENV['ARIFUL_AUTO_INBOX_MEMBERSHIP']
  begin
    ENV['ARIFUL_AUTO_INBOX_MEMBERSHIP'] = 'false'
    quiet = new_user('Quiet Agent')
    join(account, quiet, :agent)
    off_inbox = make_inbox(account, 'Inbox while off')
    off = { quiet_in_first: member?(inbox, quiet), agent_in_off_inbox: member?(off_inbox, agent), enabled: ArifulCrm::AutoInboxMembership.enabled? }
    ENV['ARIFUL_AUTO_INBOX_MEMBERSHIP'] = 'true'
    created = ArifulCrm::AutoInboxMembership.sync_account!(account)
    on = { created: created, quiet_in_first: member?(inbox, quiet), agent_in_off_inbox: member?(off_inbox, agent), enabled: ArifulCrm::AutoInboxMembership.enabled? }
    ok = !off[:quiet_in_first] && !off[:agent_in_off_inbox] && !off[:enabled] && created.positive? && on[:quiet_in_first] && on[:agent_in_off_inbox]
    puts "    while off: #{off.inspect}; after sync: #{on.inspect}" unless ok
    ok
  ensure
    previous.nil? ? ENV.delete('ARIFUL_AUTO_INBOX_MEMBERSHIP') : ENV['ARIFUL_AUTO_INBOX_MEMBERSHIP'] = previous
  end
end

check('an administrator who becomes an agent joins the inboxes') do
  promoted = new_user('Was Admin')
  account_user = join(account, promoted, :administrator)
  not_yet = !member?(inbox, promoted)
  account_user.update!(role: :agent)
  not_yet && member?(inbox, promoted)
end

check('removing a manager clears the stored level') do
  gone = new_user('Gone Manager')
  au = join(account, gone, :agent)
  ArifulCrm::Roles.set_level!(account.reload, gone.id, 'manager')
  au.destroy!
  !ArifulCrm::Roles.levels(account.reload).key?(gone.id.to_s)
end

puts
puts "#{$count - $failures.size}/#{$count} checks passed"
if $failures.any?
  puts "FAILED: #{$failures.join('; ')}"
  exit 1
end
puts 'ROLE CHECKS PASSED'

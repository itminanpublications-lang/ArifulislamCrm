# Auto-provisioning for a fresh Chatwoot install.
#
# One self-contained Rails runner script that does everything the individual
# scripts in this folder do, in order, so it can run unattended on first boot
# from a pre-built image. The individual scripts are kept for manual use.
#
#   docker run --rm --env-file ... ghcr.io/itminanpublications-lang/arifulislamcrm-setup:latest
#
# Safe to run more than once. Every step is idempotent, which matters more than
# the flag file: on a host that gives this container no persistent volume the
# flag is lost on restart and the whole script re-runs.
#
# The "done" flag is VERSIONED (.setup_done_v<SETUP_VERSION>). A flag only says
# "this version of the script finished", so a server that was set up by an
# older version does not skip the steps added later. To make already-set-up
# servers run a new step, add the step and raise SETUP_VERSION: the new flag
# name does not exist there yet, so the script runs again. The unversioned
# .setup_done written by version 1 is ignored on purpose.
#
#   version 1  labels, attributes, branding, automation user, bot, webhook
#   version 2  adds the meta_lead_stage conversation attribute
#
# A credential is printed ONCE, between markers, at the moment it is created.
# Those lines go to the container log, so treat that log as secret and rotate
# the tokens once you have copied them. Each new credential is also saved to
# /app/storage/.setup_credentials (mode 600) the moment it is created, which is
# easier to copy from than a log. A credential that already existed is NOT
# printed again and the file is left alone. If you lost one, the manual scripts
# in this folder (create_*_print_token.rb, create_webhook_print_secret.rb) print
# the existing value.

require 'fileutils'
require 'securerandom'
require 'time'

SETUP_VERSION = 2

# SETUP_STORAGE_DIR exists only so the tests can use a temporary folder.
STORAGE_DIR = ENV.fetch('SETUP_STORAGE_DIR', '/app/storage').freeze
FLAG_FILE = File.join(STORAGE_DIR, ".setup_done_v#{SETUP_VERSION}").freeze
LEGACY_FLAG_FILE = File.join(STORAGE_DIR, '.setup_done').freeze
CREDENTIALS_FILE = File.join(STORAGE_DIR, '.setup_credentials').freeze

DB_WAIT_SECONDS = 120
ACCOUNT_WAIT_SECONDS = 300
BRAND = 'Ariful Islam CRM'.freeze

@failures = []
@credentials = {} # created in THIS run (and printed once)
@existing = []    # credentials that already existed (never printed again)
@account = nil

def log(message)
  puts message
  $stdout.flush
end

def step(name)
  log "--- #{name} ---"
  yield
  log "    #{name}: ok"
rescue StandardError => e
  @failures << name
  log "    #{name}: FAILED #{e.class}: #{e.message}"
  log "      #{e.backtrace&.first}"
end

# --- preconditions --------------------------------------------------------

def already_done?
  unless File.exist?(FLAG_FILE)
    if File.exist?(LEGACY_FLAG_FILE)
      log "Old flag #{LEGACY_FLAG_FILE} found. It was written by setup version 1, which did not"
      log "  create everything version #{SETUP_VERSION} does, so it is ignored. Running setup version #{SETUP_VERSION}."
    end
    return false
  end

  log "Setup version #{SETUP_VERSION} already completed (#{FLAG_FILE}), skipping."
  true
end

def wait_for_database
  deadline = Time.now + DB_WAIT_SECONDS
  loop do
    begin
      ActiveRecord::Base.connection.execute('SELECT 1')
      log "Database reachable after #{(DB_WAIT_SECONDS - (deadline - Time.now)).round}s"
      return true
    rescue StandardError => e
      if Time.now >= deadline
        log "ERROR: no database connection after #{DB_WAIT_SECONDS}s (#{e.class}: #{e.message})"
        return false
      end
      log "  waiting for the database... (#{e.class})"
      sleep 3
    end
  end
end

# The admin has to finish Chatwoot's own onboarding form before an account
# exists. Until then there is nothing to attach labels or webhooks to.
def wait_for_account
  deadline = Time.now + ACCOUNT_WAIT_SECONDS
  loop do
    account = begin
      Account.first
    rescue StandardError
      nil
    end

    if account
      @account = account
      log "Account found: id=#{account.id} name=#{account.name.inspect}"
      return true
    end

    if Time.now >= deadline
      log "ERROR: no account after #{ACCOUNT_WAIT_SECONDS}s."
      log '       Open Chatwoot in a browser and complete the onboarding, then run this again.'
      return false
    end

    log '  waiting for the admin to finish onboarding...'
    sleep 5
  end
end

# --- a) labels and contact attributes -------------------------------------

def setup_labels_and_attributes
  labels = [
    ['kotha-hoyeche',  'Talked to the customer',                   '#6B7280'],
    ['group-add-baki', 'Still needs adding to the group',          '#F59E0B'],
    ['final-hoyni',    'Not finalised yet',                        '#F97316'],
    ['order',          'Order placed',                             '#3B82F6'],
    ['confirmed',      'Order confirmed',                          '#22C55E'],
    ['cancelled',      'Cancelled',                                '#EF4444']
  ]

  labels.each do |title, description, color|
    label = Label.find_or_initialize_by(account_id: @account.id, title: title)
    created = label.new_record?
    label.description = description if label.description.blank?
    label.color = color
    label.show_on_sidebar = true
    label.save!
    log "    label #{title.ljust(16)} #{created ? 'created' : 'updated'}"
  end

  stage_values = %w[new kotha-hoyeche group-add-baki final-hoyni order confirmed cancelled]

  attributes = [
    ['Protishthan',       'protishthan',     'text',   [],           'Business or organisation name'],
    ['Stage',             'stage',           'list',   stage_values, 'Where this contact is in the sales flow'],
    ['Order Value (BDT)', 'order_value_bdt', 'number', [],           'Order value in BDT, used for the Meta Purchase event']
  ]

  upsert_attributes(attributes, :contact_attribute)
end

# Shared by steps a, c and d. Re-running refreshes display names, descriptions
# and list values without touching data already stored on records.
def upsert_attributes(rows, model)
  rows.each do |display_name, key, type, values, description|
    record = CustomAttributeDefinition.find_or_initialize_by(
      account_id: @account.id,
      attribute_key: key,
      attribute_model: model
    )
    created = record.new_record?
    record.attribute_display_name = display_name
    record.attribute_display_type = type
    record.attribute_description = description
    record.attribute_values = values || []
    record.save!
    log "    #{model} #{key.ljust(18)} #{type.ljust(7)} #{created ? 'created' : 'updated'}"
  end
end

# --- b) branding ----------------------------------------------------------

def setup_branding
  %w[INSTALLATION_NAME BRAND_NAME].each do |name|
    config = InstallationConfig.find_by(name: name)
    if config.nil?
      log "    #{name}: not present in installation_configs, skipped"
      next
    end
    if config.value == BRAND
      log "    #{name}: already #{BRAND.inspect}"
    else
      config.update!(value: BRAND)
      log "    #{name}: set to #{BRAND.inspect}"
    end
  end

  # GlobalConfig caches these in Redis and has no ENV fallback, so without this
  # the dashboard keeps showing the old name until the cache expires.
  begin
    GlobalConfig.clear_cache
    log '    GlobalConfig cache cleared'
  rescue StandardError => e
    log "    GlobalConfig cache clear skipped (#{e.class})"
  end
end

# --- c) follow-up attributes ----------------------------------------------

def setup_followup_attributes
  upsert_attributes([
                      ['Follow-up date', 'follow_up_date', 'date', [],
                       'Date to be reminded about this conversation. Read in Asia/Dhaka time.'],
                      ['Follow-up note', 'follow_up_note', 'text', [],
                       'What to do when the follow-up falls due. Shown in the reminder note.']
                    ], :conversation_attribute)

  label = Label.find_or_initialize_by(account_id: @account.id, title: 'follow-up-due')
  created = label.new_record?
  label.description = 'A follow-up date has fallen due. Added automatically.' if label.description.blank?
  label.color = '#F6A623'
  label.show_on_sidebar = true
  label.save!
  log "    label follow-up-due   #{created ? 'created' : 'updated'}"
end

# --- d) lead source attributes --------------------------------------------

def setup_lead_source_attributes
  lead_sources = [
    'Facebook Ads', 'Facebook Organic', 'Instagram', 'WhatsApp Direct',
    'Website', 'Referral', 'YouTube', 'Other'
  ]

  upsert_attributes([
                      ['Lead source', 'lead_source', 'list', lead_sources,
                       'Where this lead came from. Set automatically for Click-to-WhatsApp ads, otherwise chosen by the agent.']
                    ], :contact_attribute)

  # On the conversation, not the contact: one contact can click several ads
  # over time, and on the contact each click would overwrite the last.
  upsert_attributes([
                      ['Ad ID', 'fb_ad_id', 'text', [],
                       "Meta's referral.source_id: the ad or post this conversation started from."],
                      ['CTWA click ID', 'ctwa_clid', 'text', [],
                       'Meta Click-to-WhatsApp click id. Never hash it; Meta matches on the raw value.'],
                      ['Ad URL', 'fb_ad_source_url', 'text', [],
                       "Meta's referral.source_url: a link to the ad or post."]
                    ], :conversation_attribute)
end

# --- e-bis) Meta lead stage -----------------------------------------------

def setup_meta_lead_stage
  meta_stages = ['Intake', 'Qualified', 'Not qualified', 'Converted', 'Lost']

  upsert_attributes([
                      ['Meta Lead Stage', 'meta_lead_stage', 'list', meta_stages,
                       'Drives Meta Conversions API events. Intake->LeadSubmitted, Qualified->QualifiedLead, Converted->Purchase, Lost/Not qualified->no event.']
                    ], :conversation_attribute)
end

# --- e) automation user ---------------------------------------------------

def setup_automation_user
  email = 'automation@localhost.local'
  user = User.find_by(email: email)
  created = user.nil?

  if created
    # Generated here, used once to satisfy the model's complexity rules, then
    # dropped. Only the bcrypt hash remains, so nobody can log in as this user;
    # the access token below is the only way it is ever used.
    password = "#{SecureRandom.alphanumeric(48)}7aZ!"
    user = User.new(
      name: 'Automation',
      display_name: 'Automation',
      email: email,
      password: password,
      password_confirmation: password
    )
    user.skip_confirmation!
    user.save!
    password = nil
    log '    user created'
    # Straight away, before anything else in this step can fail: this is the
    # only time the token is shown.
    announce_new_credential('ADMINTOKEN', 'CHATWOOT_ADMIN_TOKEN', user.access_token&.token, 'the automation user')
  else
    log '    user already existed'
  end

  account_user = AccountUser.find_or_initialize_by(account_id: @account.id, user_id: user.id)
  account_user.role = :administrator
  account_user.save!

  raise 'the automation user has no access token' if user.access_token&.token.blank?

  log "    user_id=#{user.id} role=#{account_user.role}"
  return if created

  @existing << 'CHATWOOT_ADMIN_TOKEN'
  log '    automation user already existed, token not shown again'
end

# --- f) follow-up bot -----------------------------------------------------

def setup_followup_bot
  # Deliberately NOT connected to an inbox. An AgentBotInbox would make
  # Chatwoot route incoming customer messages to this bot and could hold
  # conversations in "pending"; it is only needed as an identity to post as.
  bot = AgentBot.find_or_initialize_by(account_id: @account.id, name: 'Follow-up Bot')
  created = bot.new_record?
  bot.description = 'Posts follow-up reminder notes. Not connected to any inbox.'
  bot.bot_type = :webhook
  bot.save!

  token = bot.access_token&.token
  raise 'the follow-up bot has no access token' if token.blank?

  # Straight away: this is the only time a new token is shown.
  announce_new_credential('BOTTOKEN', 'CHATWOOT_BOT_TOKEN', token, 'the follow-up bot') if created

  log "    bot id=#{bot.id} #{created ? 'created' : 'already existed'} inboxes=#{bot.inboxes.count}"
  return if created

  @existing << 'CHATWOOT_BOT_TOKEN'
  log '    follow-up bot already existed, token not shown again'
end

# --- g) webhook -----------------------------------------------------------

def setup_webhook
  url = 'http://bridge:3000/webhook'
  # The bridge needs BOTH: conversation_updated (lead stage, sales ledger) and
  # message_created (lead source from Click-to-WhatsApp ads).
  wanted = %w[conversation_updated message_created]

  # Find-or-reuse: Chatwoot validates url uniqueness per account, so creating
  # this a second time would raise. Reuse the existing row.
  webhook = @account.webhooks.find_by(url: url)
  created = webhook.nil?
  if created
    webhook = @account.webhooks.create!(url: url, subscriptions: wanted, webhook_type: :account_type)
    log '    webhook created'
    # Straight away: this is the only time the secret is shown.
    announce_new_credential('SECRET', 'CHATWOOT_WEBHOOK_SECRET', webhook.secret, 'the webhook')
  else
    log '    webhook already existed, reusing it'
  end

  # ADD-ONLY: add the events that are missing, never remove one that is there
  # (someone may have subscribed this webhook to another event on purpose).
  current = Array(webhook.subscriptions)
  missing = wanted - current
  unless missing.empty?
    webhook.update!(subscriptions: current | wanted)
    log "    webhook subscriptions: added #{missing.inspect}"
  end

  raise 'the webhook has no secret' if webhook.secret.blank?

  log "    webhook id=#{webhook.id} events=#{webhook.subscriptions.inspect}"
  log "<<<WEBHOOK_ID:#{webhook.id}>>>"
  return if created

  @existing << 'CHATWOOT_WEBHOOK_SECRET'
  log '    webhook already existed, secret not shown again'
end

# --- credentials file and flag -------------------------------------------

def read_credentials_file
  return {} unless File.exist?(CREDENTIALS_FILE)

  File.readlines(CREDENTIALS_FILE, chomp: true).each_with_object({}) do |line, found|
    next if line.strip.empty? || line.start_with?('#')

    key, value = line.split('=', 2)
    found[key] = value if key && value
  end
rescue StandardError
  {}
end

# Called at the moment a credential is CREATED, not at the end of the run. It
# was printed only once, so a crash or a failing later step must not be able to
# lose it. Credentials saved by an earlier run stay in the file: this adds or
# replaces only the one given. Nothing is written when nothing was created.
def remember_credential(key, value)
  @credentials[key] = value

  FileUtils.mkdir_p(STORAGE_DIR)
  all = read_credentials_file.merge(key => value)
  body = +"# Written by setup/auto_setup.rb (setup version #{SETUP_VERSION}), updated #{Time.now.utc.iso8601}\n"
  body << "# Copy these into the bridge settings, then delete this file.\n"
  all.each { |name, secret| body << "#{name}=#{secret}\n" }

  File.open(CREDENTIALS_FILE, 'w', 0o600) { |file| file.write(body) }
  File.chmod(0o600, CREDENTIALS_FILE)
  log "    #{key} saved to #{CREDENTIALS_FILE} (mode 600)"
rescue StandardError => e
  log "WARNING: could not save #{key} to #{CREDENTIALS_FILE} (#{e.class}: #{e.message})"
  log '         Copy it from the marker line above instead.'
end

def write_flag_file
  FileUtils.mkdir_p(STORAGE_DIR)
  File.write(FLAG_FILE, "#{Time.now.utc.iso8601}\n")
  log "Flag written to #{FLAG_FILE}"
rescue StandardError => e
  log "WARNING: could not write #{FLAG_FILE} (#{e.class}: #{e.message})"
  log '         Setup will run again on the next start. Every step is idempotent,'
  log '         and credentials that already exist are not printed again.'
end

# Prints a NEWLY created credential, once, between markers, and saves it. Called
# straight after the record is created. Never called for one that already existed.
def announce_new_credential(marker, key, value, what)
  raise "#{what} has no #{key}" if value.blank?

  log "<<<#{marker}:#{value}>>>"
  remember_credential(key, value)
end

def list_or_none(items)
  items.empty? ? 'none' : items.join(', ')
end

def print_credentials_notice
  if @credentials.empty?
    log 'No new credentials were created in this run, so there is nothing new to copy.'
    log 'Credentials printed by an earlier run are unchanged and are not shown again.'
  else
    log "IMPORTANT: new credentials were created: #{@credentials.keys.join(', ')}."
    log '           Copy them from the marker lines above (ADMINTOKEN / BOTTOKEN / SECRET)'
    log "           into the bridge settings. They are also in #{CREDENTIALS_FILE} (mode 600);"
    log '           delete that file once copied. These lines are in the container log too -'
    log '           treat it as secret, and rotate the tokens if that log is shared.'
  end
end

# --- main -----------------------------------------------------------------

exit 0 if already_done?

log '=== Ariful Islam CRM auto setup ==='
exit 1 unless wait_for_database
exit 1 unless wait_for_account

step('a) labels and contact attributes') { setup_labels_and_attributes }
step('b) branding') { setup_branding }
step('c) follow-up attributes') { setup_followup_attributes }
step('d) lead source attributes') { setup_lead_source_attributes }
step('e-bis) meta lead stage') { setup_meta_lead_stage }
step('e) automation user') { setup_automation_user }
step('f) follow-up bot') { setup_followup_bot }
step('g) account webhook') { setup_webhook }

log ''
log '=== summary ==='
log "account      : id=#{@account.id} #{@account.name.inspect}"
log "labels       : #{Label.where(account_id: @account.id).order(:title).pluck(:title).join(', ')}"
log "contact attrs: #{CustomAttributeDefinition.where(account_id: @account.id,
                                                     attribute_model: :contact_attribute).order(:attribute_key).pluck(:attribute_key).join(', ')}"
log "conv attrs   : #{CustomAttributeDefinition.where(account_id: @account.id,
                                                     attribute_model: :conversation_attribute).order(:attribute_key).pluck(:attribute_key).join(', ')}"
log "new credentials      : #{list_or_none(@credentials.keys)}"
log "already existed (not shown again): #{list_or_none(@existing)}"

if @failures.empty?
  write_flag_file
  log ''
  log "All steps completed (setup version #{SETUP_VERSION})."
  print_credentials_notice
  exit 0
else
  log ''
  log "#{@failures.length} step(s) FAILED: #{@failures.join(', ')}"
  log 'No flag file written, so this will run again on the next start.'
  print_credentials_notice
  exit 1
end

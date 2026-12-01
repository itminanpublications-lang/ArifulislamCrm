# Behaviour tests for setup/auto_setup.rb. No Rails, no database, no Docker:
# the real script runs in a child process against setup/test/fake_rails.rb, with
# a temporary folder standing in for /app/storage. Run from the repo root:
#
#   ruby setup/test/auto_setup_test.rb
#
# They cover the things that went wrong or could go wrong on a server that is
# already set up: the old flag, tokens printed twice, the credentials file being
# overwritten, a failing step losing a secret, a re-run removing a webhook event.

require 'minitest/autorun'
require 'open3'
require 'json'
require 'tmpdir'
require 'fileutils'
require 'rbconfig'

class AutoSetupTest < Minitest::Test
  SETUP_DIR = File.expand_path('..', __dir__)
  SCRIPT = File.join(SETUP_DIR, 'auto_setup.rb')
  FAKE = File.join(__dir__, 'fake_rails.rb')

  MARKERS = {
    admin: /<<<ADMINTOKEN:(\h+)>>>/,
    bot: /<<<BOTTOKEN:(\h+)>>>/,
    secret: /<<<SECRET:(\h+)>>>/
  }.freeze
  ANY_MARKER = /<<<(ADMINTOKEN|BOTTOKEN|SECRET):/

  def setup
    @dir = Dir.mktmpdir('auto-setup-test')
    @storage = File.join(@dir, 'storage')
    FileUtils.mkdir_p(@storage)
    @db = File.join(@dir, 'fake_db.json')
  end

  def teardown
    FileUtils.remove_entry(@dir)
  end

  # --- helpers --------------------------------------------------------------

  def run_setup(extra_env = {})
    env = { 'SETUP_STORAGE_DIR' => @storage, 'FAKE_DB' => @db }.merge(extra_env)
    output, status = Open3.capture2e(env, RbConfig.ruby, '-r', FAKE, SCRIPT)
    [output, status.exitstatus]
  end

  def flag_v2 = File.join(@storage, '.setup_done_v2')
  def legacy_flag = File.join(@storage, '.setup_done')
  def credentials_path = File.join(@storage, '.setup_credentials')

  def secrets_in(output)
    MARKERS.transform_values { |pattern| output[pattern, 1] }
  end

  def credentials
    return {} unless File.exist?(credentials_path)

    File.readlines(credentials_path, chomp: true)
        .reject { |line| line.empty? || line.start_with?('#') }
        .to_h { |line| line.split('=', 2) }
  end

  def db
    JSON.parse(File.read(@db))
  end

  def edit_db
    data = db
    yield data
    File.write(@db, JSON.generate(data))
  end

  def attribute_keys
    db['CustomAttributeDefinition'].map { |row| row['attribute_key'] }
  end

  # What the live server looks like: set up by version 1 (tokens already printed
  # and used), unversioned flag present, no meta_lead_stage yet.
  def make_it_look_like_the_old_live_server
    FileUtils.rm_f(flag_v2)
    File.write(legacy_flag, "2026-11-01T00:00:00Z\n")
    edit_db { |data| data['CustomAttributeDefinition'].reject! { |row| row['attribute_key'] == 'meta_lead_stage' } }
  end

  # --- the script itself ----------------------------------------------------

  def test_the_script_has_valid_ruby_syntax
    output, status = Open3.capture2e(RbConfig.ruby, '-c', SCRIPT)
    assert status.success?, output
    assert_match(/Syntax OK/, output)
  end

  # --- a fresh install ------------------------------------------------------

  def test_fresh_install_prints_each_credential_once_and_saves_it
    output, code = run_setup
    assert_equal 0, code, output

    secrets = secrets_in(output)
    secrets.each { |name, value| refute_nil value, "the #{name} marker is missing" }
    MARKERS.each_key { |name| assert_equal 1, output.scan(MARKERS[name]).length, "#{name} printed more than once" }
    refute_match(/already existed, (token|secret) not shown again/, output)

    saved = credentials
    assert_equal secrets[:admin], saved['CHATWOOT_ADMIN_TOKEN']
    assert_equal secrets[:bot], saved['CHATWOOT_BOT_TOKEN']
    assert_equal secrets[:secret], saved['CHATWOOT_WEBHOOK_SECRET']
    assert_equal '600', format('%o', File.stat(credentials_path).mode & 0o777) unless Gem.win_platform?

    assert File.exist?(flag_v2), 'the versioned flag was not written'
    refute File.exist?(legacy_flag), 'the script must not write the old flag'
    assert_includes attribute_keys, 'meta_lead_stage'
  end

  def test_after_a_complete_run_the_flag_makes_the_next_start_do_nothing
    run_setup
    output, code = run_setup

    assert_equal 0, code, output
    assert_match(/already completed/, output)
    refute_match(ANY_MARKER, output)
    refute_match(/--- a\) labels/, output, 'no step should run')
  end

  # --- the old flag ----------------------------------------------------------

  def test_the_old_flag_does_not_stop_the_run
    File.write(legacy_flag, "2026-11-01T00:00:00Z\n")

    output, code = run_setup
    assert_equal 0, code, output
    assert_match(/Old flag .*\.setup_done found/, output)
    assert_match(/--- e-bis\) meta lead stage ---/, output)
    assert File.exist?(flag_v2)
    assert File.exist?(legacy_flag), 'the old flag is left alone'
    assert_includes attribute_keys, 'meta_lead_stage'
  end

  # --- the already-set-up server ------------------------------------------------

  def test_on_the_live_server_meta_lead_stage_is_created_and_no_secret_is_shown_again
    first_output, = run_setup
    tokens = secrets_in(first_output).values
    credentials_before = File.read(credentials_path)

    make_it_look_like_the_old_live_server
    refute_includes attribute_keys, 'meta_lead_stage'

    output, code = run_setup
    assert_equal 0, code, output

    assert_includes attribute_keys, 'meta_lead_stage', 'the missing attribute was not created'
    assert File.exist?(flag_v2), 'the versioned flag was not written'
    assert File.exist?(legacy_flag), 'the old flag is left alone'

    refute_match(ANY_MARKER, output, 'a credential marker was printed again')
    tokens.each { |token| refute_includes output, token, 'a token value appeared in the log' }
    assert_match(/automation user already existed, token not shown again/, output)
    assert_match(/follow-up bot already existed, token not shown again/, output)
    assert_match(/webhook already existed, secret not shown again/, output)
    assert_match(/No new credentials were created/, output)

    assert_equal credentials_before, File.read(credentials_path), 'the credentials file was rewritten'
  end

  def test_re_running_does_not_duplicate_anything
    run_setup
    counts = db.transform_values(&:length)

    FileUtils.rm_f(flag_v2)
    output, code = run_setup
    assert_equal 0, code, output
    assert_equal counts, db.transform_values(&:length)
  end

  # --- the credentials file ------------------------------------------------------

  def test_a_new_secret_is_added_to_the_file_and_the_old_ones_stay
    first = secrets_in(run_setup.first)

    FileUtils.rm_f(flag_v2)
    edit_db { |data| data['Webhook'].clear } # as if only the webhook were missing
    output, code = run_setup
    assert_equal 0, code, output

    secrets = secrets_in(output)
    refute_nil secrets[:secret], 'the new webhook secret was not printed'
    refute_equal first[:secret], secrets[:secret]
    assert_nil secrets[:admin]
    assert_nil secrets[:bot]

    saved = credentials
    assert_equal first[:admin], saved['CHATWOOT_ADMIN_TOKEN']
    assert_equal first[:bot], saved['CHATWOOT_BOT_TOKEN']
    assert_equal secrets[:secret], saved['CHATWOOT_WEBHOOK_SECRET']
  end

  def test_credentials_are_saved_even_when_a_later_step_fails
    output, code = run_setup('FAKE_FAIL_WEBHOOK' => '1')

    assert_equal 1, code, output
    assert_match(/g\) account webhook: FAILED/, output)
    refute File.exist?(flag_v2), 'a failed run must not write the flag'

    secrets = secrets_in(output)
    saved = credentials
    assert_equal secrets[:admin], saved['CHATWOOT_ADMIN_TOKEN'], 'the admin token printed above was not saved'
    assert_equal secrets[:bot], saved['CHATWOOT_BOT_TOKEN'], 'the bot token printed above was not saved'
    assert_nil saved['CHATWOOT_WEBHOOK_SECRET']

    # The next start finishes the job. The two tokens printed by the failed run
    # are NOT printed again; only the webhook secret is new.
    retry_output, retry_code = run_setup
    assert_equal 0, retry_code, retry_output
    retry_secrets = secrets_in(retry_output)
    assert_nil retry_secrets[:admin]
    assert_nil retry_secrets[:bot]
    refute_nil retry_secrets[:secret]
    assert_equal retry_secrets[:secret], credentials['CHATWOOT_WEBHOOK_SECRET']
    assert_equal secrets[:admin], credentials['CHATWOOT_ADMIN_TOKEN']
    assert File.exist?(flag_v2)
  end

  # --- the webhook ----------------------------------------------------------------

  BOTH_EVENTS = %w[conversation_updated message_created].freeze

  def webhook_events
    db['Webhook'].first['subscriptions']
  end

  def test_a_new_webhook_subscribes_to_both_events
    output, code = run_setup
    assert_equal 0, code, output
    assert_equal 1, db['Webhook'].length
    assert_equal BOTH_EVENTS, webhook_events.sort
  end

  # The live server: its webhook was made by version 1, with only
  # conversation_updated. The re-run adds message_created, without printing the
  # secret again and without making a second webhook.
  def test_the_live_webhook_with_one_event_gets_the_other_added
    first_output, = run_setup
    secret = secrets_in(first_output)[:secret]
    FileUtils.rm_f(flag_v2)
    edit_db { |data| data['Webhook'].each { |row| row['subscriptions'] = ['conversation_updated'] } }

    output, code = run_setup
    assert_equal 0, code, output
    assert_equal BOTH_EVENTS, webhook_events.sort
    assert_equal 1, db['Webhook'].length
    assert_match(/webhook subscriptions: added \["message_created"\]/, output)
    refute_match(ANY_MARKER, output)
    refute_includes output, secret
  end

  def test_an_event_someone_else_added_is_kept_and_both_are_still_added
    run_setup
    FileUtils.rm_f(flag_v2)
    edit_db { |data| data['Webhook'].each { |row| row['subscriptions'] = ['contact_created'] } }

    output, code = run_setup
    assert_equal 0, code, output
    assert_equal %w[contact_created conversation_updated message_created], webhook_events.sort
  end

  def test_nothing_is_written_to_the_webhook_when_both_events_are_already_there
    run_setup
    FileUtils.rm_f(flag_v2)
    edit_db { |data| data['Webhook'].each { |row| row['subscriptions'] = %w[message_created conversation_updated] } }

    output, code = run_setup
    assert_equal 0, code, output
    assert_equal %w[message_created conversation_updated], webhook_events, 'an unchanged webhook was rewritten'
    refute_match(/webhook subscriptions: added/, output)
  end

  def test_a_re_run_never_removes_a_webhook_event
    run_setup
    FileUtils.rm_f(flag_v2)
    both = %w[conversation_updated message_created]
    edit_db { |data| data['Webhook'].each { |row| row['subscriptions'] = both } }

    output, code = run_setup
    assert_equal 0, code, output
    assert_equal both, db['Webhook'].first['subscriptions'].sort
  end

  def test_a_re_run_adds_the_missing_event_and_keeps_the_others
    run_setup
    FileUtils.rm_f(flag_v2)
    edit_db { |data| data['Webhook'].each { |row| row['subscriptions'] = ['message_created'] } }

    output, code = run_setup
    assert_equal 0, code, output
    assert_equal %w[conversation_updated message_created], db['Webhook'].first['subscriptions'].sort
    assert_match(/webhook subscriptions: added/, output)
  end
end

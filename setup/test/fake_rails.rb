# A tiny stand-in for the Rails models that setup/auto_setup.rb uses, so the
# script can be run and tested WITHOUT Rails, a database or Docker:
#
#   ruby -r ./setup/test/fake_rails.rb setup/auto_setup.rb
#
# Only the calls the script makes are implemented. State lives in the JSON file
# named by FAKE_DB, so several runs one after another behave like re-runs
# against the same database. Test only; never loaded in the real image.
#
# FAKE_FAIL_WEBHOOK=1 makes creating the webhook fail, to test a step failing
# after earlier steps already created (and printed) their credentials.

require 'json'
require 'securerandom'

# ActiveSupport's blank?, which the script uses on strings and nil.
class Object
  def blank?
    respond_to?(:empty?) ? empty? : !self
  end
end

class String
  def blank?
    strip.empty?
  end
end

module ActiveRecord
  class Base
    def self.connection
      @connection ||= Class.new { def execute(_sql) = true }.new
    end
  end
end

module GlobalConfig
  def self.clear_cache = true
end

# Rows are plain hashes with string keys; the models are thin wrappers.
class FakeModel
  REGISTRY = []

  # What `where(...)` returns: just enough for order(...).pluck(...).
  class Relation
    def initialize(rows)
      @rows = rows
    end

    def order(key)
      Relation.new(@rows.sort_by { |row| row[key.to_s].to_s })
    end

    def pluck(key)
      @rows.map { |row| row[key.to_s] }
    end

    def count
      @rows.length
    end
  end

  class << self
    attr_writer :rows

    def inherited(subclass)
      super
      REGISTRY << subclass
    end

    def rows
      @rows ||= []
    end

    def next_id
      (rows.map { |row| row['id'].to_i }.max || 0) + 1
    end

    # Symbols and numbers compare as text, as they do after a JSON round trip.
    def matches?(row, attrs)
      attrs.all? { |key, value| row[key.to_s].to_s == value.to_s }
    end

    def from_row(row)
      record = new
      record.instance_variable_set(:@attributes, row.dup)
      record.instance_variable_set(:@persisted, true)
      record
    end

    def find_by(attrs)
      row = rows.find { |candidate| matches?(candidate, attrs) }
      row && from_row(row)
    end

    def find_or_initialize_by(attrs)
      find_by(attrs) || new(attrs)
    end

    def first
      row = rows.first
      row && from_row(row)
    end

    def where(attrs)
      Relation.new(rows.select { |row| matches?(row, attrs) })
    end
  end

  def initialize(attrs = {})
    @attributes = {}
    @persisted = false
    attrs.each { |key, value| write(key, value) }
  end

  def new_record?
    !@persisted
  end

  def id
    @attributes['id']
  end

  def update!(attrs)
    attrs.each { |key, value| write(key, value) }
    save!
  end

  def save!
    if new_record?
      before_insert
      @attributes['id'] = self.class.next_id
      self.class.rows << @attributes.dup
      @persisted = true
    else
      index = self.class.rows.index { |row| row['id'] == id }
      self.class.rows[index] = @attributes.dup
    end
    true
  end

  def before_insert; end

  # Any other name reads or writes an attribute, like an ActiveRecord column.
  def method_missing(name, *args)
    key = name.to_s
    return write(key.chomp('='), args.first) if key.end_with?('=')

    @attributes[key]
  end

  def respond_to_missing?(_name, _include_private = false)
    false
  end

  private

  def write(key, value)
    @attributes[key.to_s] = value.is_a?(Symbol) ? value.to_s : value
  end
end

# User and AgentBot get an access token when they are created.
module TokenOwner
  def before_insert
    super
    @attributes['access_token_value'] = SecureRandom.hex(20)
  end

  def access_token
    value = @attributes['access_token_value']
    value && Struct.new(:token).new(value)
  end
end

class Webhook < FakeModel
  def before_insert
    super
    raise 'injected failure: the webhook could not be created' if ENV['FAKE_FAIL_WEBHOOK'] == '1'

    @attributes['secret'] = SecureRandom.hex(16)
  end
end

# account.webhooks.find_by(...) / create!(...)
class WebhookScope
  def initialize(account_id)
    @account_id = account_id
  end

  def find_by(attrs)
    Webhook.find_by(attrs.merge(account_id: @account_id))
  end

  def create!(attrs)
    webhook = Webhook.new(attrs.merge(account_id: @account_id))
    webhook.save!
    webhook
  end
end

class Account < FakeModel
  def webhooks
    WebhookScope.new(id)
  end
end

class Label < FakeModel; end
class CustomAttributeDefinition < FakeModel; end
class InstallationConfig < FakeModel; end
class AccountUser < FakeModel; end

class User < FakeModel
  include TokenOwner

  def skip_confirmation!; end
end

class AgentBot < FakeModel
  include TokenOwner

  def inboxes
    Struct.new(:count).new(0)
  end
end

# --- the database file ------------------------------------------------------

DB_PATH = ENV.fetch('FAKE_DB')

if File.exist?(DB_PATH)
  stored = JSON.parse(File.read(DB_PATH))
  FakeModel::REGISTRY.each { |model| model.rows = stored.fetch(model.name, []) }
else
  # A fresh Chatwoot install after onboarding: one account, default branding.
  Account.rows << { 'id' => 1, 'name' => 'Test Shop' }
  InstallationConfig.rows << { 'id' => 1, 'name' => 'INSTALLATION_NAME', 'value' => 'Chatwoot' }
  InstallationConfig.rows << { 'id' => 2, 'name' => 'BRAND_NAME', 'value' => 'Chatwoot' }
end

# Runs on exit 0 and exit 1 alike, so a failed run is saved too.
at_exit do
  File.write(DB_PATH, JSON.generate(FakeModel::REGISTRY.to_h { |model| [model.name, model.rows] }))
end

# Ariful Islam CRM: our own audit log. Who changed what, and when.
#
# Rows go into the audits table that Chatwoot already has (Audited::Audit; no migration), with an action that
# starts with "ariful." (and the older "ariful_login_as" of the Super Admin Login button). Chatwoot's own audit
# screen is an enterprise feature and is not used here.
#
#   level_changed       Agents page / Super Admin Roles: Administrator, Manager or Agent set for someone
#   role_changed        a native role change made in Chatwoot's own Agents page
#   stage_changed       meta_lead_stage of a conversation changed
#   labels_changed      labels of a conversation added or removed
#   super_admin_login   a Super Admin signed in to the Super Admin console
#   account_login       a Super Admin used "Login" on an account row (written by ArifulCrm::AccountLogin)
#
# Settings changes and logo uploads happen in the bridge, which keeps its own part of the log; the Audit page
# (/panel/audit) shows both together.
#
# Recording never breaks the action it records: a failure is logged and swallowed.
require 'csv'

module ArifulCrm
  module AuditLog
    PREFIX = 'ariful.'.freeze
    LEGACY_LOGIN_ACTION = 'ariful_login_as'.freeze
    KINDS = %w[level_changed role_changed stage_changed labels_changed super_admin_login account_login].freeze
    LEVEL_LABEL = { 'administrator' => 'Administrator', 'manager' => 'Manager', 'agent' => 'Agent' }.freeze
    MAX_LIMIT = 1000
    DEFAULT_LIMIT = 200
    SUPPRESS_KEY = :ariful_audit_suppressed

    module_function

    def action_for(kind)
      kind.to_s == 'account_login' ? LEGACY_LOGIN_ACTION : "#{PREFIX}#{kind}"
    end

    def kind_of(action)
      return 'account_login' if action == LEGACY_LOGIN_ACTION

      action.to_s.delete_prefix(PREFIX)
    end

    # Runs a block during which role changes are not recorded one by one (the caller records one row itself).
    def suppress
      previous = Thread.current[SUPPRESS_KEY]
      Thread.current[SUPPRESS_KEY] = true
      yield
    ensure
      Thread.current[SUPPRESS_KEY] = previous
    end

    def suppressed?
      Thread.current[SUPPRESS_KEY] == true
    end

    # account: Account or id (nil for something that belongs to no account); actor: User/SuperAdmin or nil.
    def record(kind:, account: nil, actor: nil, associated: nil, changes: {}, comment: nil, ip: nil, auditable: nil)
      account_id = account.respond_to?(:id) ? account.id : account
      target = auditable || (account_id ? ['Account', account_id] : nil)
      details = { 'actor_email' => actor&.email, 'actor_name' => actor&.name }.compact.merge(changes.to_h.stringify_keys)
      Audited::Audit.create!(
        auditable_id: target&.last,
        auditable_type: target&.first,
        associated_id: associated&.last,
        associated_type: associated&.first,
        user_id: actor&.id,
        user_type: actor ? 'User' : nil,
        username: actor&.email || 'system',
        action: action_for(kind),
        audited_changes: details,
        comment: comment.to_s.truncate(500),
        remote_address: ip.to_s.presence
      )
    rescue StandardError => e
      Rails.logger.error("[ariful_crm] audit record failed (#{kind}): #{e.class}: #{e.message}")
      nil
    end

    # --- reading ------------------------------------------------------------------------------------

    def parse_time(value, end_of_day: false)
      text = value.to_s.strip
      return nil if text.empty?

      time = Time.zone.parse(text)
      return nil if time.nil?

      end_of_day && text.match?(/\A\d{4}-\d{2}-\d{2}\z/) ? time.end_of_day : time
    rescue ArgumentError
      nil
    end

    # filters: account_id (limits to one account), user (part of an email/name, or a user id), kind, from, to
    # (dates or times), limit. Newest first.
    def query(filters = {})
      scope = Audited::Audit.where('action LIKE ? OR action = ?', "#{PREFIX}%", LEGACY_LOGIN_ACTION)
      scope = scope.where(auditable_type: 'Account', auditable_id: filters[:account_id]) if filters[:account_id]
      kind = filters[:kind].to_s
      scope = scope.where(action: action_for(kind)) if KINDS.include?(kind)
      user = filters[:user].to_s.strip
      if user.match?(/\A\d+\z/)
        scope = scope.where(user_id: user.to_i, user_type: 'User')
      elsif user.present?
        pattern = "%#{ActiveRecord::Base.sanitize_sql_like(user.downcase)}%"
        scope = scope.where('LOWER(username) LIKE ? OR LOWER(CAST(audited_changes AS text)) LIKE ?', pattern, pattern)
      end
      from = parse_time(filters[:from])
      to = parse_time(filters[:to], end_of_day: true)
      scope = scope.where('audits.created_at >= ?', from) if from
      scope = scope.where('audits.created_at <= ?', to) if to
      limit = filters[:limit].to_i
      limit = DEFAULT_LIMIT if limit <= 0
      scope.order(id: :desc).limit([limit, MAX_LIMIT].min).map { |audit| serialize(audit) }
    end

    def level_label(level)
      LEVEL_LABEL[level.to_s] || level.to_s.presence || 'none'
    end

    def serialize(audit)
      changes = audit.audited_changes.is_a?(Hash) ? audit.audited_changes : {}
      kind = kind_of(audit.action)
      {
        id: audit.id,
        source: 'rails',
        at: audit.created_at.utc.iso8601,
        kind: kind,
        actor: changes['actor_email'] || changes['super_admin_email'] || audit.username,
        account_id: audit.auditable_type == 'Account' ? audit.auditable_id : changes['account_id'],
        summary: summary(kind, changes),
        ip: audit.remote_address
      }
    end

    def summary(kind, c)
      case kind
      when 'level_changed'
        "#{c['target_email']}: #{level_label(c['from'])} -> #{level_label(c['to'])}"
      when 'role_changed'
        "#{c['target_email']}: role #{c['from']} -> #{c['to']}"
      when 'stage_changed'
        "Conversation ##{c['conversation_id']}: stage #{c['from'].presence || 'none'} -> #{c['to'].presence || 'none'}"
      when 'labels_changed'
        parts = []
        parts << "added #{Array(c['added']).join(', ')}" if Array(c['added']).any?
        parts << "removed #{Array(c['removed']).join(', ')}" if Array(c['removed']).any?
        "Conversation ##{c['conversation_id']}: labels #{parts.join('; ')}"
      when 'super_admin_login'
        "Super Admin #{c['super_admin_email'] || c['actor_email']} signed in"
      when 'account_login'
        "#{c['super_admin_email']} logged in as #{c['as_user_email']} (account #{c['account_id']})"
      else
        kind
      end
    end

    # CSV text for rows from query(). A cell that starts with = + - @ (or a tab / return) gets a leading quote so a
    # spreadsheet never runs it as a formula.
    HEADERS = %w[time kind actor account summary ip].freeze

    def csv_cell(value)
      text = value.to_s
      text.match?(/\A[=+\-@\t\r]/) ? "'#{text}" : text
    end

    def to_csv(rows)
      CSV.generate do |csv|
        csv << HEADERS
        rows.each do |row|
          csv << [row[:at], row[:kind], row[:actor], row[:account_id], row[:summary], row[:ip]].map { |v| csv_cell(v) }
        end
      end
    end

    # --- the places that record ------------------------------------------------------------------

    def record_super_admin_login(super_admin, ip)
      record(kind: 'super_admin_login', actor: super_admin, auditable: ['User', super_admin.id],
             changes: { 'super_admin_email' => super_admin.email }, comment: "Super Admin #{super_admin.email} signed in", ip: ip)
    end

    def record_level(account:, actor:, target_user:, from:, to:, ip: nil)
      return if from.to_s == to.to_s

      record(kind: 'level_changed', account: account, actor: actor, associated: ['User', target_user.id],
             changes: { 'target_user_id' => target_user.id, 'target_email' => target_user.email, 'from' => from.to_s, 'to' => to.to_s },
             comment: "#{target_user.email}: #{level_label(from)} -> #{level_label(to)}", ip: ip)
    end

    def record_role(account_user)
      return if suppressed?

      from, to = account_user.saved_change_to_role
      record(kind: 'role_changed', account: account_user.account_id, actor: Current.user, associated: ['User', account_user.user_id],
             changes: { 'target_user_id' => account_user.user_id, 'target_email' => account_user.user&.email, 'from' => role_name(from), 'to' => role_name(to) },
             comment: "role #{role_name(from)} -> #{role_name(to)}")
    end

    def role_name(value)
      value.is_a?(Integer) ? AccountUser.roles.key(value).to_s : value.to_s
    end

    def record_conversation_changes(conversation)
      return if suppressed?

      stage_from, stage_to = stage_change(conversation)
      if stage_from != stage_to
        record(kind: 'stage_changed', account: conversation.account_id, actor: Current.user, associated: ['Conversation', conversation.id],
               changes: { 'conversation_id' => conversation.display_id, 'from' => stage_from.to_s, 'to' => stage_to.to_s },
               comment: "stage #{stage_from} -> #{stage_to}")
      end

      return unless conversation.saved_change_to_label_list?

      before, after = conversation.previous_changes[:label_list]
      return unless before.is_a?(Array) && after.is_a?(Array)

      added = after - before
      removed = before - after
      return if added.empty? && removed.empty?

      record(kind: 'labels_changed', account: conversation.account_id, actor: Current.user, associated: ['Conversation', conversation.id],
             changes: { 'conversation_id' => conversation.display_id, 'added' => added, 'removed' => removed },
             comment: "labels +#{added.join(',')} -#{removed.join(',')}")
    end

    def stage_change(conversation)
      return [nil, nil] unless conversation.saved_change_to_custom_attributes?

      before, after = conversation.saved_change_to_custom_attributes
      [before.is_a?(Hash) ? before['meta_lead_stage'] : nil, after.is_a?(Hash) ? after['meta_lead_stage'] : nil]
    end
  end
end

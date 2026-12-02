# The read-only "what each role can access" table of the Roles page. It is NOT
# typed in by hand: every row asks the real Chatwoot policies (with our B1
# prepends) about a stand-in account user of each level, so the table cannot
# drift from what is enforced.
module ArifulCrm
  module RoleMatrix
    ROLES = %w[administrator manager agent].freeze

    # Just enough of an AccountUser for the policies and ArifulCrm::Roles.
    class Stand
      attr_reader :user_id, :account

      Holder = Struct.new(:internal_attributes)

      def initialize(role)
        @role = role
        @user_id = 1
        levels = role == 'manager' ? { '1' => ArifulCrm::Roles::MANAGER } : {}
        @account = Holder.new({ ArifulCrm::Roles::KEY => { 'levels' => levels } })
      end

      def administrator?
        @role == 'administrator'
      end

      def agent?
        !administrator?
      end
    end

    module_function

    def context_for(role)
      { user: nil, account: nil, account_user: Stand.new(role) }
    end

    def permissions_for(role)
      stand = Stand.new(role)
      return ['administrator'] if stand.administrator?
      return ArifulCrm::Roles::MANAGER_PERMISSIONS.dup if ArifulCrm::Roles.manager?(stand)

      ['agent']
    end

    # [label, ->(context) { true/false }]
    CHECKS = [
      ['Reports', ->(c) { ReportPolicy.new(c, :report).view? }],
      ['Contacts: import', ->(c) { ContactPolicy.new(c, Contact).import? }],
      ['Contacts: export', ->(c) { ContactPolicy.new(c, Contact).export? }],
      ['Contacts: delete', ->(c) { ContactPolicy.new(c, Contact).destroy? }],
      ['Knowledge base: articles', ->(c) { ArticlePolicy.new(c, Article).create? }],
      ['Knowledge base: categories', ->(c) { CategoryPolicy.new(c, Category).create? }],
      ['Knowledge base: portals (create)', ->(c) { PortalPolicy.new(c, Portal).create? }],
      ['Settings: agents', ->(c) { UserPolicy.new(c, User).create? }],
      ['Settings: inboxes', ->(c) { InboxPolicy.new(c, Inbox).create? }],
      ['Settings: automation', ->(c) { AutomationRulePolicy.new(c, AutomationRule).create? }],
      ['Settings: account', ->(c) { AccountPolicy.new(c, nil).update? }],
      ['Conversations: delete', ->(c) { ConversationPolicy.new(c, Conversation).destroy? }]
    ].freeze

    # [{ label:, administrator: true/false, manager: ..., agent: ... }, ...]
    def rows
      contexts = ROLES.index_with { |role| context_for(role) }
      CHECKS.map do |label, check|
        row = { label: label }
        ROLES.each do |role|
          row[role.to_sym] = begin
            check.call(contexts[role]) ? true : false
          rescue StandardError
            nil
          end
        end
        row
      end
    end
  end
end

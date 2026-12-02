# Prepended to Inbox: a new inbox gets every agent and manager of its account.
module ArifulCrm
  module InboxExtension
    def self.prepended(base)
      base.after_create_commit :ariful_add_agents
    end

    private

    def ariful_add_agents
      ArifulCrm::AutoInboxMembership.safely('add agents to inbox') do
        ArifulCrm::AutoInboxMembership.add_agents_to_inbox(self)
      end
    end
  end
end

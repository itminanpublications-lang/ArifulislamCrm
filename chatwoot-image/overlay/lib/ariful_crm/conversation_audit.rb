# Prepended to Conversation (see ArifulCrm::Extensions): after a conversation is saved, its stage and label
# changes are written to the audit log. Cheap when neither changed.
module ArifulCrm
  module ConversationAudit
    def self.prepended(base)
      base.after_update_commit :ariful_audit_changes
    end

    private

    def ariful_audit_changes
      return unless saved_change_to_custom_attributes? || saved_change_to_label_list?

      ArifulCrm::AuditLog.record_conversation_changes(self)
    rescue StandardError => e
      Rails.logger.error("[ariful_crm] audit hook failed: #{e.class}: #{e.message}")
    end
  end
end

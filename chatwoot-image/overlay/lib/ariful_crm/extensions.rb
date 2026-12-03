# Applies our prepends. Called from config/initializers/ariful_crm.rb inside
# to_prepare. Safe to call more than once.
module ArifulCrm
  module Extensions
    module_function

    def apply!
      prepend_once(AccountUser, ArifulCrm::AccountUserExtension)
      prepend_once(Inbox, ArifulCrm::InboxExtension)
      prepend_once(ReportPolicy, ArifulCrm::PolicyExtensions::ReportAccess)
      prepend_once(ContactPolicy, ArifulCrm::PolicyExtensions::ContactAccess)
      prepend_once(ArticlePolicy, ArifulCrm::PolicyExtensions::ArticleAccess)
      prepend_once(CategoryPolicy, ArifulCrm::PolicyExtensions::CategoryAccess)
      prepend_once(SuperAdmin::NavigationHelper, ArifulCrm::SuperAdminNavigation)
      prepend_once(ApplicationMailer, ArifulCrm::MailerBrand)
      prepend_once(Conversation, ArifulCrm::ConversationAudit)
      prepend_once(I18n::Backend::Simple, ArifulCrm::I18nBrand)
      apply_sender!
    end

    # Mails come from "Ariful Islam CRM <noreply@host>" unless the server sets MAILER_SENDER_EMAIL itself.
    def apply_sender!
      sender = ArifulCrm::Branding.default_sender
      return if sender.nil?

      [ApplicationMailer, ConversationReplyMailer].each { |klass| klass.default(from: sender) }
    end

    def prepend_once(klass, mod)
      klass.prepend(mod) unless klass.ancestors.include?(mod)
    end
  end
end

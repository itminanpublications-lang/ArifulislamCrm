# Ariful Islam CRM: every mail subject that says "Chatwoot" (for example "Your Chatwoot account deletion has been
# scheduled") says our name instead. Mail bodies are rebranded by the overlay copies of the mail templates and by
# ArifulCrm::Branding.rebrand_translations!.
module ArifulCrm
  module MailerBrand
    private

    def send_mail_with_liquid(*args)
      first = args[0]
      if first.is_a?(Hash) && first[:subject].is_a?(String)
        args = args.dup
        args[0] = first.merge(subject: ArifulCrm::Branding.rebrand(first[:subject]))
      end
      super(*args)
    end
  end
end

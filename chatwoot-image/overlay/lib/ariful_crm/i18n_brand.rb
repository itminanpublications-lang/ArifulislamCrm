# Ariful Islam CRM: whenever the I18n backend (re)loads its translation files, the word "Chatwoot" in a text for
# people is replaced by our name, in every language. Prepended to I18n::Backend::Simple by ArifulCrm::Extensions, so
# it does not matter when Rails loads or reloads the locale files (boot, I18n.reload!, a changed file in development).
module ArifulCrm
  module I18nBrand
    protected

    def init_translations
      super
      begin
        ArifulCrm::Branding.rebrand_translations!(self)
      rescue StandardError => e
        # never let a text change stop the application from starting
        Rails.logger&.warn("[ariful_crm] translation rebrand skipped: #{e.class}: #{e.message}")
      end
    end
  end
end

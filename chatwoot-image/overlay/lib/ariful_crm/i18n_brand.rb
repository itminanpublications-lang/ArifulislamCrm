# Ariful Islam CRM: whenever the I18n backend (re)loads its translation files, the word "Chatwoot" in a text for
# people is replaced by our name, in every language. Prepended to I18n::Backend::Simple by ArifulCrm::Extensions, so
# it does not matter when Rails loads or reloads the locale files (boot, I18n.reload!, a changed file in development).
module ArifulCrm
  module I18nBrand
    protected

    def init_translations
      super
      ArifulCrm::Branding.rebrand_translations!(self)
    end
  end
end

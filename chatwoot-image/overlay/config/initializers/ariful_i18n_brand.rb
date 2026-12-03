# Ariful Islam CRM: in every language the server ships (en, bn, ...), the word "Chatwoot" in a text for people
# becomes our name. Header names (X-Chatwoot-...) and the folder name chatwoot/tools are left alone
# (see ArifulCrm::Branding::WORD). Runs once after Rails has loaded its locale files; safe to run again.
Rails.application.config.after_initialize do
  count = ArifulCrm::Branding.rebrand_translations!
  Rails.logger.info("[ariful_crm] rebranded #{count} translation texts")
rescue StandardError => e
  Rails.logger.warn("[ariful_crm] translation rebrand skipped: #{e.class}: #{e.message}")
end

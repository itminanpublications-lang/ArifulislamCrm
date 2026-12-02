# Ariful Islam CRM overlay (not part of Chatwoot). Applies our own code from
# lib/ariful_crm/ on top of the stock classes: the Manager level and automatic
# inbox membership. No core file is edited.
Rails.application.config.to_prepare do
  ArifulCrm::Extensions.apply!
end

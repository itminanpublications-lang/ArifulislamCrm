# Part H - the dashboard side of the branding and the Agents "Level" dropdown. No source file is modified.
#
#   DASHBOARD_SCRIPTS  the twelve lines that load our files from /panel/ (ui-strings, ui-tweaks, call widget, sidebar,
#                      agents-manager). docs/dashboard-scripts-ui-tweaks.md has the same list.
#   INSTALLATION_NAME, BRAND_NAME
#                      our name (the customer chat widget, the survey page and many dashboard texts read it).
#   BRAND_URL, WIDGET_BRAND_URL, TERMS_URL, PRIVACY_URL
#                      where Chatwoot's own links (login page footer, widget "powered by", terms, privacy)
#                      point. Chatwoot's defaults are its own website; here they point at our own address.
#
# Safe to run again. Set ARIFUL_BASE_URL (and optionally ARIFUL_TERMS_URL / ARIFUL_PRIVACY_URL) in the
# environment of the rails container to use other addresses. Run with:
#   Get-Content part_h_frontend_config.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -
#
# Nothing here switches on an enterprise feature.

BASE_URL = (ENV['ARIFUL_BASE_URL'].presence || 'https://crm.itminanpublications.com').sub(%r{/+\z}, '')

DASHBOARD_SCRIPTS_VALUE = [
  '<link rel="stylesheet" href="/panel/ui-tweaks.css">',
  '<script src="/panel/ui-strings.js" defer></script>',
  '<script src="/panel/ui-tweaks.js" defer></script>',
  '<link rel="stylesheet" href="/panel/call-widget.css">',
  '<script src="/panel/logic.js" defer></script>',
  '<script src="/panel/sla-logic.js" defer></script>',
  '<script src="/panel/softphone.js" defer></script>',
  '<script src="/panel/call-widget.js" defer></script>',
  '<link rel="stylesheet" href="/panel/sidebar.css">',
  '<script src="/panel/sidebar.js" defer></script>',
  '<link rel="stylesheet" href="/panel/agents-manager.css">',
  '<script src="/panel/agents-manager.js" defer></script>'
].join("\n").freeze

TARGETS = {
  # the widget's and survey's "Powered by" text and the dashboard's "Chatwoot" words follow these two
  'INSTALLATION_NAME' => 'Ariful Islam CRM',
  'BRAND_NAME' => 'Ariful Islam CRM',
  'DASHBOARD_SCRIPTS' => DASHBOARD_SCRIPTS_VALUE,
  'BRAND_URL' => BASE_URL,
  'WIDGET_BRAND_URL' => BASE_URL,
  'TERMS_URL' => ENV['ARIFUL_TERMS_URL'].presence || BASE_URL,
  'PRIVACY_URL' => ENV['ARIFUL_PRIVACY_URL'].presence || BASE_URL
}.freeze

TARGETS.each do |name, target|
  config = InstallationConfig.find_or_initialize_by(name: name)
  puts "CONFIG #{name}: before=#{config.value.inspect}"
  if config.persisted? && config.value == target
    puts "CONFIG #{name}: already set, nothing to do"
    next
  end

  begin
    config.value = target
    config.save!
    puts "CONFIG #{name}: after=#{config.reload.value.inspect}"
  rescue StandardError => e
    puts "CONFIG #{name}: FAILED #{e.class}: #{e.message}"
  end
end

begin
  GlobalConfig.clear_cache
  puts 'CACHE: cleared with GlobalConfig.clear_cache'
rescue StandardError => e
  puts "CACHE: clear skipped (#{e.class})"
end

puts '--- read back from the database ---'
InstallationConfig.where(name: TARGETS.keys).order(:name).each do |c|
  puts "#{c.name} = #{c.value.inspect}"
end
puts 'PART_H_DONE'

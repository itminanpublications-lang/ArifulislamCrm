# Part G - point Chatwoot's logo settings at our own brand files. No source file is modified.
# The files themselves ship inside our Chatwoot image (chatwoot-image/overlay/public/brand-assets/),
# so this only sets the three installation settings. Safe to run again.
# Run with:
#   Get-Content part_g_logo.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -

TARGETS = {
  'LOGO' => '/brand-assets/logo.svg',
  'LOGO_DARK' => '/brand-assets/logo_dark.svg',
  'LOGO_THUMBNAIL' => '/brand-assets/logo_thumbnail.svg'
}.freeze

TARGETS.each do |name, target|
  config = InstallationConfig.find_by(name: name)
  if config.nil?
    puts "CONFIG #{name}: MISSING from installation_configs (open the app once so Chatwoot seeds it)"
    next
  end

  puts "CONFIG #{name}: before=#{config.value.inspect} locked=#{config.locked.inspect}"
  if config.value == target
    puts "CONFIG #{name}: already set, nothing to do"
  else
    begin
      config.update!(value: target)
      puts "CONFIG #{name}: after=#{config.reload.value.inspect}"
    rescue StandardError => e
      puts "CONFIG #{name}: FAILED #{e.class}: #{e.message}"
    end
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
  puts "#{c.name} = #{c.value.inspect} (locked=#{c.locked.inspect})"
end
puts 'PART_G_DONE'

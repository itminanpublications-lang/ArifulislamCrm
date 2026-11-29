# Part C - set the installation name and brand name through Chatwoot's own
# installation_configs store. No source files are modified.
# Run with:
#   Get-Content part_c_branding.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -

target = 'Ariful Islam CRM'

%w[INSTALLATION_NAME BRAND_NAME].each do |name|
  config = InstallationConfig.find_by(name: name)
  if config.nil?
    puts "CONFIG #{name}: MISSING from installation_configs"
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
InstallationConfig.where(name: %w[INSTALLATION_NAME BRAND_NAME LOGO LOGO_THUMBNAIL LOGO_DARK])
                  .order(:name).each do |c|
  puts "#{c.name} = #{c.value.inspect} (locked=#{c.locked.inspect})"
end
puts 'PART_C_DONE'

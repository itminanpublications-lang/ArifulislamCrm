# Part A - conversation labels and contact custom attributes for account 1.
# Idempotent: creates what is missing, leaves anything that already exists.
# Run with:
#   Get-Content part_a_labels_and_attributes.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -

account = Account.first
if account.nil?
  puts 'ERROR: no account exists yet - finish the Chatwoot onboarding first'
  exit 1
end
puts "ACCOUNT id=#{account.id} name=#{account.name.inspect}"

labels = [
  ['kotha-hoyeche',  'Talked to the customer',                   '#6B7280'],
  ['group-add-baki', 'Still needs adding to the group',          '#F59E0B'],
  ['final-hoyni',    'Not finalised yet',                        '#F97316'],
  ['order',          'Order placed - sends Lead to Meta',        '#3B82F6'],
  ['confirmed',      'Order confirmed - sends Purchase to Meta', '#22C55E'],
  ['cancelled',      'Cancelled',                                '#EF4444']
]

labels.each do |title, description, color|
  if Label.find_by(account_id: account.id, title: title)
    puts "LABEL exists  #{title}"
  else
    begin
      Label.create!(account_id: account.id, title: title, description: description,
                    color: color, show_on_sidebar: true)
      puts "LABEL created #{title}"
    rescue StandardError => e
      puts "LABEL FAILED  #{title}: #{e.class}: #{e.message}"
    end
  end
end

stage_values = %w[new kotha-hoyeche group-add-baki final-hoyni order confirmed cancelled]

attributes = [
  ['Protishthan',       'protishthan',     'text',   nil,          'Business or organisation name'],
  ['Stage',             'stage',           'list',   stage_values, 'Where this contact is in the sales flow'],
  ['Order Value (BDT)', 'order_value_bdt', 'number', nil,          'Order value in BDT, used for the Meta Purchase event']
]

attributes.each do |display_name, key, type, values, description|
  existing = CustomAttributeDefinition.find_by(account_id: account.id, attribute_key: key,
                                               attribute_model: 'contact_attribute')
  if existing
    puts "ATTR  exists  #{key} (#{existing.attribute_display_type})"
  else
    begin
      CustomAttributeDefinition.create!(
        account_id: account.id,
        attribute_display_name: display_name,
        attribute_key: key,
        attribute_display_type: type,
        attribute_model: 'contact_attribute',
        attribute_description: description,
        attribute_values: values || []
      )
      puts "ATTR  created #{key} (#{type})"
    rescue StandardError => e
      puts "ATTR  FAILED  #{key}: #{e.class}: #{e.message}"
    end
  end
end

puts '--- final state ---'
puts "LABELS: #{Label.where(account_id: account.id).order(:title).pluck(:title).join(', ')}"
CustomAttributeDefinition.where(account_id: account.id, attribute_model: 'contact_attribute')
                         .order(:attribute_key).each do |d|
  puts "ATTR: #{d.attribute_key} type=#{d.attribute_display_type} values=#{d.attribute_values.inspect}"
end
puts 'PART_A_DONE'

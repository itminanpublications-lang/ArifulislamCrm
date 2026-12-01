# TASK: Meta lead stage attribute.
#
# meta_lead_stage lives on the CONVERSATION because it drives the Meta
# Conversions API for Business Messaging events. Each stage value maps to one
# event (or no event). Labels are no longer used for Meta events.
#
# Idempotent: safe to re-run. Re-running refreshes the list values.
#
# Run with:
#   Get-Content setup\part_f_meta_lead_stage.rb | docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails bundle exec rails runner -

acc = Account.first
if acc.nil?
  puts 'ERROR: no account exists yet - finish the Chatwoot onboarding first'
  exit 1
end
puts "ACCOUNT id=#{acc.id} name=#{acc.name.inspect}"

STAGES = ['Intake', 'Qualified', 'Not qualified', 'Converted', 'Lost'].freeze

rec = acc.custom_attribute_definitions.find_or_initialize_by(
  attribute_key: 'meta_lead_stage',
  attribute_model: :conversation_attribute
)
created = rec.new_record?
rec.attribute_display_name = 'Meta Lead Stage'
rec.attribute_display_type = 'list'
rec.attribute_description = 'Drives Meta Conversions API events. Intake->LeadSubmitted, Qualified->QualifiedLead, Converted->Purchase, Lost/Not qualified->no event.'
rec.attribute_values = STAGES
rec.save!
puts "meta_lead_stage: #{created ? 'CREATED' : 'updated'} (id=#{rec.id}, values=#{rec.attribute_values.inspect})"

puts '--- all conversation attributes now ---'
acc.custom_attribute_definitions.where(attribute_model: :conversation_attribute)
                                .order(:attribute_key).each do |d|
  puts "  #{d.attribute_key.ljust(18)} #{d.attribute_display_type.ljust(7)} #{d.attribute_values.inspect}"
end

puts 'PART_F_DONE'

# TASK 13 part 1: the two conversation custom attributes the follow-up
# reminder job reads, and the label it applies. Idempotent: safe to re-run.

acc = Account.find(1)

defs = [
  { key: 'follow_up_date', name: 'Follow-up date', type: 'date',
    desc: 'Date to be reminded about this conversation. Read in Asia/Dhaka time.' },
  { key: 'follow_up_note', name: 'Follow-up note', type: 'text',
    desc: 'What to do when the follow-up falls due. Shown in the reminder note.' }
]

defs.each do |d|
  rec = acc.custom_attribute_definitions.find_or_initialize_by(
    attribute_key: d[:key],
    attribute_model: :conversation_attribute
  )
  created = rec.new_record?
  rec.attribute_display_name = d[:name]
  rec.attribute_display_type = d[:type]
  rec.attribute_description = d[:desc]
  rec.save!
  puts "attribute #{d[:key]}: #{created ? 'CREATED' : 'already existed'} " \
       "(model=#{rec.attribute_model}, type=#{rec.attribute_display_type}, id=#{rec.id})"
end

label = acc.labels.find_or_initialize_by(title: 'follow-up-due')
label_created = label.new_record?
label.color = '#F6A623' if label.color.blank?
label.description = 'A follow-up date has fallen due. Added automatically.' if label.description.blank?
label.save!
puts "label follow-up-due: #{label_created ? 'CREATED' : 'already existed'} " \
     "(id=#{label.id}, color=#{label.color})"

puts "--- conversation attributes now ---"
acc.custom_attribute_definitions.where(attribute_model: :conversation_attribute).order(:id).each do |d|
  puts "  #{d.attribute_key} (#{d.attribute_display_type})"
end

puts 'PART_D_DONE'

# TASK 14 part 2: lead source tracking.
#
# lead_source lives on the CONTACT, because where a person came from is a
# property of the person. The ad fields live on the CONVERSATION, because one
# contact can click several different ads over time; keeping ctwa_clid with the
# conversation that produced it means a later conversion event is attributed to
# the right ad instead of the most recent one.
#
# Idempotent: safe to re-run. Re-running also refreshes the list values.

acc = Account.find(1)

LEAD_SOURCES = [
  'Facebook Ads',
  'Facebook Organic',
  'Instagram',
  'WhatsApp Direct',
  'Website',
  'Referral',
  'YouTube',
  'Other'
].freeze

defs = [
  { model: :contact_attribute, key: 'lead_source', name: 'Lead source', type: 'list',
    values: LEAD_SOURCES,
    desc: 'Where this lead came from. Set automatically for Click-to-WhatsApp ads, otherwise chosen by the agent.' },

  { model: :conversation_attribute, key: 'fb_ad_id', name: 'Ad ID', type: 'text', values: [],
    desc: "Meta's referral.source_id: the ad or post this conversation started from." },

  { model: :conversation_attribute, key: 'ctwa_clid', name: 'CTWA click ID', type: 'text', values: [],
    desc: 'Meta Click-to-WhatsApp click id. Never hash it; Meta matches on the raw value.' },

  { model: :conversation_attribute, key: 'fb_ad_source_url', name: 'Ad URL', type: 'text', values: [],
    desc: "Meta's referral.source_url: a link to the ad or post." }
]

defs.each do |d|
  rec = acc.custom_attribute_definitions.find_or_initialize_by(
    attribute_key: d[:key],
    attribute_model: d[:model]
  )
  created = rec.new_record?
  rec.attribute_display_name = d[:name]
  rec.attribute_display_type = d[:type]
  rec.attribute_description = d[:desc]
  rec.attribute_values = d[:values]
  rec.save!
  puts "#{d[:model]} #{d[:key]}: #{created ? 'CREATED' : 'updated'} " \
       "(type=#{rec.attribute_display_type}, id=#{rec.id}, values=#{rec.attribute_values.inspect})"
end

puts '--- all attribute definitions now ---'
acc.custom_attribute_definitions.order(:attribute_model, :id).each do |d|
  puts "  #{d.attribute_model.ljust(22)} #{d.attribute_key.ljust(18)} #{d.attribute_display_type}"
end

puts 'PART_E_DONE'

# Ariful Islam CRM: the one place the product name lives for the Rails side (Super Admin views, mails, texts).
module ArifulCrm
  module Branding
    NAME = 'Ariful Islam CRM'.freeze

    # The capitalised word "Chatwoot" in a text for people. Left alone on purpose:
    #   "X-Chatwoot-..." (header names), "chatwoot/tools" (a folder name, lower case), and
    #   words that merely contain it (ChatwootHub, chatwoot_cloud ...).
    WORD = /(?<![A-Za-z0-9_\-\/])Chatwoot(?![A-Za-z0-9_\/])/

    module_function

    def rebrand(text)
      return text unless text.is_a?(String) && text.include?('Chatwoot')

      text.gsub(WORD, NAME)
    end

    # "Ariful Islam CRM <noreply@host>" unless the server sets MAILER_SENDER_EMAIL itself.
    # Returns nil when the sender must stay as it is (set by the server, or no host known).
    def default_sender
      return nil if ENV['MAILER_SENDER_EMAIL'].to_s.strip != ''

      host = URI.parse(ENV['FRONTEND_URL'].to_s).host
      host.present? ? "#{NAME} <noreply@#{host}>" : nil
    rescue URI::InvalidURIError
      nil
    end

    # Walks the loaded translations of every language and rebrands their texts. Returns how many it changed.
    def rebrand_translations!(backend = I18n.backend)
      backend.send(:init_translations) if backend.respond_to?(:init_translations, true) && !backend.initialized?
      changed = 0
      walk = lambda do |node|
        case node
        when Hash
          node.each do |key, value|
            if value.is_a?(String)
              fresh = rebrand(value)
              next if fresh.equal?(value) || fresh == value

              node[key] = fresh
              changed += 1
            else
              walk.call(value)
            end
          end
        when Array
          node.each_with_index do |value, index|
            if value.is_a?(String)
              fresh = rebrand(value)
              next if fresh == value

              node[index] = fresh
              changed += 1
            else
              walk.call(value)
            end
          end
        end
      end
      backend.send(:translations).each_value { |tree| walk.call(tree) }
      changed
    end
  end
end

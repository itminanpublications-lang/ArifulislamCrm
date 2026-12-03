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
    # The loaded trees can be frozen, so nothing is changed in place: a branch with a changed text is rebuilt and
    # put back under its language.
    def rebrand_translations!(backend = I18n.backend)
      backend.send(:init_translations) if backend.respond_to?(:init_translations, true) && !backend.initialized?
      changed = 0
      translations = backend.send(:translations)
      translations.keys.each do |locale|
        tree, count = rebrand_tree(translations[locale])
        next if count.zero?

        translations[locale] = tree
        changed += count
      end
      changed
    end

    # [new_node, number_of_changed_texts]; the same node comes back when nothing changed in it.
    def rebrand_tree(node)
      case node
      when String
        fresh = rebrand(node)
        fresh == node ? [node, 0] : [fresh, 1]
      when Hash
        count = 0
        copy = {}
        node.each do |key, value|
          fresh, n = rebrand_tree(value)
          copy[key] = fresh
          count += n
        end
        count.zero? ? [node, 0] : [copy, count]
      when Array
        count = 0
        copy = node.map do |value|
          fresh, n = rebrand_tree(value)
          count += n
          fresh
        end
        count.zero? ? [node, 0] : [copy, count]
      else
        [node, 0]
      end
    end
  end
end

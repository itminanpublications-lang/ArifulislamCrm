# What a Manager may do on top of an agent. Each module is prepended to one
# Chatwoot policy and only ADDS: `super || manager`. Settings (agents, inboxes,
# automation, portals' own settings, ...) are not touched and stay
# administrator-only.
module ArifulCrm
  module PolicyExtensions
    # Reports
    module ReportAccess
      def view?
        super || ArifulCrm::Roles.manager?(@account_user)
      end
    end

    # Contacts: import and export (the data import/export policies follow these).
    # Deleting a contact stays administrator-only.
    module ContactAccess
      def import?
        super || ArifulCrm::Roles.manager?(@account_user)
      end

      def export?
        super || ArifulCrm::Roles.manager?(@account_user)
      end
    end

    # Knowledge base articles
    module ArticleAccess
      %i[show? update? edit? create? destroy? reorder?].each do |action|
        define_method(action) do
          super() || ArifulCrm::Roles.manager?(@account_user)
        end
      end
    end

    # Knowledge base categories
    module CategoryAccess
      %i[show? update? edit? create? destroy? reorder?].each do |action|
        define_method(action) do
          super() || ArifulCrm::Roles.manager?(@account_user)
        end
      end
    end
  end
end

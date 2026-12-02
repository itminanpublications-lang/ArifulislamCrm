# Applies our prepends. Called from config/initializers/ariful_crm.rb inside
# to_prepare. Safe to call more than once.
module ArifulCrm
  module Extensions
    module_function

    def apply!
      prepend_once(AccountUser, ArifulCrm::AccountUserExtension)
      prepend_once(Inbox, ArifulCrm::InboxExtension)
      prepend_once(ReportPolicy, ArifulCrm::PolicyExtensions::ReportAccess)
      prepend_once(ContactPolicy, ArifulCrm::PolicyExtensions::ContactAccess)
      prepend_once(ArticlePolicy, ArifulCrm::PolicyExtensions::ArticleAccess)
      prepend_once(CategoryPolicy, ArifulCrm::PolicyExtensions::CategoryAccess)
      prepend_once(SuperAdmin::NavigationHelper, ArifulCrm::SuperAdminNavigation)
    end

    def prepend_once(klass, mod)
      klass.prepend(mod) unless klass.ancestors.include?(mod)
    end
  end
end

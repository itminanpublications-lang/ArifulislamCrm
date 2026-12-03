# Prepended to SuperAdmin::NavigationHelper: three extra sidebar links, "Roles",
# "Login log" and "Audit log". The icons are ones the Super Admin stylesheet already contains.
module ArifulCrm
  module SuperAdminNavigation
    def primary_nav_items
      group = t('super_admin.navigation.groups.instance')
      super + [
        { label: 'Roles', url: super_admin_ariful_roles_path, icon: 'i-lucide-user-cog',
          active: controller_name == 'ariful_roles', group: group },
        { label: 'Login log', url: super_admin_ariful_login_log_path, icon: 'i-lucide-history',
          active: controller_name == 'ariful_login_logs', group: group },
        { label: 'Audit log', url: super_admin_ariful_audit_log_path, icon: 'i-lucide-scroll-text',
          active: controller_name == 'ariful_audit_logs', group: group }
      ]
    end
  end
end

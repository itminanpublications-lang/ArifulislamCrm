# Included by our Super Admin pages. Only a signed-in Super Admin may reach
# them: everybody else gets a plain 404 (the page looks as if it does not exist),
# and every POST is CSRF-protected.
module ArifulCrm
  module SuperAdminOnly
    extend ActiveSupport::Concern

    included do
      protect_from_forgery with: :exception
      skip_before_action :authenticate_super_admin!
      before_action :ariful_require_super_admin
    end

    private

    def ariful_require_super_admin
      head :not_found unless current_super_admin.present?
    end
  end
end

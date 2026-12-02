# Super Admin > Login log: the last 200 "Login as the account administrator" actions.
class SuperAdmin::ArifulLoginLogsController < SuperAdmin::ApplicationController
  include ArifulCrm::SuperAdminOnly

  def show
    @rows = ArifulCrm::AccountLogin.recent(200)
  end
end

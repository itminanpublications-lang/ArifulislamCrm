# Ariful Islam CRM: the Agents page "Level" dropdown saves here (see ArifulCrm::LevelsApi).
#
#   GET   /api/v1/accounts/:account_id/ariful/levels                     everybody of the account with their level
#   PATCH /api/v1/accounts/:account_id/ariful/levels  {email|user_id, level}
#
# Chatwoot's own sign-in (dashboard session headers or an access token) decides who is asking; only an
# ADMINISTRATOR of this account may read or change levels. Everybody else gets 403.
class Api::V1::Accounts::ArifulLevelsController < Api::V1::Accounts::BaseController
  before_action :ariful_require_administrator

  def index
    render json: { levels: ArifulCrm::LevelsApi.list(Current.account) }
  end

  def update
    result = ArifulCrm::LevelsApi.apply(
      account: Current.account,
      actor: Current.account_user,
      level: params[:level],
      user_id: params[:user_id],
      email: params[:email],
      ip: request.remote_ip
    )
    render json: result[:body], status: result[:status]
  end

  private

  def ariful_require_administrator
    return if Current.account_user&.administrator?

    render json: { error: 'Only administrators can change levels' }, status: :forbidden
  end
end

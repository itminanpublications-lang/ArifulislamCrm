// The order list (/panel/orders). Data: /panel/api/orders (administrators and Managers see every order, an agent
// sees only their own). Same rules as the other pages: textContent only, the agent's own session, nothing stored.

(function () {
  'use strict';

  const U = window.StaffUi;
  if (!U) return;
  const $ = U.$;
  let accountId = null;

  function params() {
    return {
      account_id: accountId, from: $('f-from').value, to: $('f-to').value, agent: $('f-agent').value.trim(),
      status: $('f-status').value, purchase: $('f-purchase').value
    };
  }

  function purchaseCell(order) {
    const span = document.createElement('span');
    span.className = `st-mode ${order.purchase.sent ? 'sent' : order.purchase.outcome === 'failed' ? 'failed' : 'dry_run'}`;
    span.textContent = order.purchase.sent ? 'Yes' : 'No';
    return span;
  }

  async function load() {
    U.setStatus('', '');
    const answer = await U.request('GET', `/panel/api/orders?${U.query(params())}`);
    if (answer.status === 404 || answer.status === 403) return U.showNotFound();
    if (answer.status !== 200 || !answer.body) return U.networkProblem();
    U.show();
    const { orders, totals, scope, truncated } = answer.body;
    $('scope').textContent = scope === 'all' ? 'You see every order (administrator / Manager).' : 'You see only your own orders.';
    U.fill($('rows'), orders, [
      (o) => o.date,
      (o) => U.link(`#${o.conversationId}`, `/app/accounts/${accountId}/conversations/${o.conversationId}`),
      (o) => o.agent,
      (o) => o.stage,
      (o) => U.money(o.value),
      (o) => o.leadSource,
      purchaseCell,
      (o) => `${o.purchase.detail || o.purchase.label}${o.purchase.at ? ` (${String(o.purchase.at).replace('T', ' ').replace(/\.\d+Z$/, ' UTC')})` : ''}`
    ]);
    $('empty').hidden = orders.length > 0;
    $('count').textContent = orders.length ? `(${orders.length}${truncated ? '+' : ''})` : '';
    $('totals').textContent = `Confirmed: ${totals.confirmed} orders, ${U.money(totals.confirmedValue)}. Cancelled / Lost: ${totals.cancelled}. Purchase sent to Meta: ${totals.purchaseSent} of ${totals.count}.`;
  }

  async function csv() {
    const status = await U.download(`/panel/api/orders?${U.query({ ...params(), format: 'csv' })}`, `orders-${new Date().toISOString().slice(0, 10)}.csv`);
    if (status !== 200) U.setStatus('error', 'The CSV could not be downloaded.');
  }

  U.start((id) => {
    accountId = id;
    $('apply').addEventListener('click', load);
    $('csv').addEventListener('click', csv);
    load();
  });
})();

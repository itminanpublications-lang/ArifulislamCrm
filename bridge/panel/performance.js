// Agent performance (/panel/performance), administrators and Managers only (the API answers 404 to everyone else).

(function () {
  'use strict';

  const U = window.StaffUi;
  if (!U) return;
  const $ = U.$;
  let accountId = null;

  const params = () => ({ account_id: accountId, from: $('f-from').value, to: $('f-to').value });

  async function load() {
    U.setStatus('', '');
    const answer = await U.request('GET', `/panel/api/performance?${U.query(params())}`);
    if (answer.status === 404 || answer.status === 403) return U.showNotFound();
    if (answer.status === 400) {
      U.show();
      return U.setStatus('error', 'The date range is not valid (at most one year, from before to).');
    }
    if (answer.status !== 200 || !answer.body) return U.networkProblem();
    U.show();
    const { rows, totals, range, unassignedOrders } = answer.body;
    $('range').textContent = `(${range.from} to ${range.to})`;
    U.fill($('rows'), rows, [
      (r) => r.name, (r) => r.conversations, (r) => r.resolved, (r) => r.firstResponse, (r) => r.ordersConfirmed, (r) => U.money(r.orderValue)
    ]);
    $('empty').hidden = rows.length > 0;
    const extra = unassignedOrders && unassignedOrders.ordersConfirmed ? ` Orders with no agent: ${unassignedOrders.ordersConfirmed} (${U.money(unassignedOrders.orderValue)}).` : '';
    $('totals').textContent = `Total: ${totals.conversations} conversations, ${totals.resolved} resolved, ${totals.ordersConfirmed} orders, ${U.money(totals.orderValue)}.${extra}`;
  }

  async function csv() {
    const status = await U.download(`/panel/api/performance?${U.query({ ...params(), format: 'csv' })}`, `agent-performance-${new Date().toISOString().slice(0, 10)}.csv`);
    if (status !== 200) U.setStatus('error', 'The CSV could not be downloaded.');
  }

  U.start((id) => {
    accountId = id;
    $('apply').addEventListener('click', load);
    $('csv').addEventListener('click', csv);
    load();
  });
})();

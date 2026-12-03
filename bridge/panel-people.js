'use strict';

// Agent performance and duplicate contacts: administrators and Managers only (panel-admin.js createStaffGuard).
//
//   GET  /panel/api/performance?account_id=N&from=&to=&format=csv
//   GET  /panel/api/duplicates?account_id=N
//   GET  /panel/api/duplicates/preview?account_id=N&base=ID&mergee=ID
//   POST /panel/api/duplicates/merge  {account_id, base_contact_id, mergee_contact_id}
//
// A merge is done by Chatwoot's own contact merge API and is written to the audit log.

const { createStaffGuard } = require('./panel-admin');
const performance = require('./performance');
const duplicates = require('./duplicates');
const { sendCsv } = require('./panel-orders');

const PERFORMANCE = '/panel/api/performance';
const DUPLICATES = '/panel/api/duplicates';
const PREVIEW = '/panel/api/duplicates/preview';
const MERGE = '/panel/api/duplicates/merge';
const PAGE_SIZE = 15;
const CACHE_MS = 60 * 1000;

function handles(pathname) {
  return [PERFORMANCE, DUPLICATES, PREVIEW, MERGE].includes(pathname);
}

function createPeopleRoutes({ chatwoot, ledger, audit, send, fail, log, deps, now = () => Date.now(), scanPages = Number(process.env.DUPLICATE_SCAN_PAGES) || 100 }) {
  const { toPositiveInt, readJsonBody } = deps;
  const staff = createStaffGuard({ chatwoot, fail, deps });
  let cache = null;

  async function handlePerformance(req, res, url) {
    const who = await staff(req, res, url.searchParams.get('account_id'));
    if (!who) return undefined;
    const range = performance.parseRange(url.searchParams.get('from'), url.searchParams.get('to'), now());
    if (range.error) return fail(res, 400, range.error);
    let agents;
    let report;
    try {
      [agents, report] = await Promise.all([chatwoot.listAgents(), chatwoot.getAgentSummaryReport(range.since, range.until)]);
    } catch (err) {
      log('warn', { msg: 'performance: Chatwoot could not be read', error: err.message });
      return fail(res, 502, 'chatwoot_unreachable');
    }
    let rows = [];
    try {
      rows = ledger.listRows();
    } catch {
      rows = [];
    }
    const result = performance.buildPerformance({ agents, report, ledgerRows: rows, range });
    if (url.searchParams.get('format') === 'csv') return sendCsv(res, performance.toCsv(result.rows), `agent-performance-${range.from}_${range.to}.csv`);
    return send(res, 200, { range: { from: range.from, to: range.to }, ...result });
  }

  async function scanContacts() {
    if (cache && now() - cache.at < CACHE_MS) return cache.value;
    const contacts = [];
    let complete = true;
    for (let page = 1; page <= scanPages; page += 1) {
      const answer = await chatwoot.listContactsPage(page);
      const batch = answer && Array.isArray(answer.payload) ? answer.payload : [];
      contacts.push(...batch);
      if (batch.length < PAGE_SIZE) break;
      if (page === scanPages) complete = false;
    }
    const value = { groups: duplicates.findDuplicates(contacts), scanned: contacts.length, complete };
    cache = { at: now(), value };
    return value;
  }

  async function handleList(req, res, url) {
    const who = await staff(req, res, url.searchParams.get('account_id'));
    if (!who) return undefined;
    try {
      return send(res, 200, await scanContacts());
    } catch (err) {
      log('warn', { msg: 'duplicates: contacts could not be read', error: err.message });
      return fail(res, 502, 'chatwoot_unreachable');
    }
  }

  async function loadPair(baseId, mergeeId) {
    const [base, mergee] = await Promise.all([chatwoot.getContact(baseId), chatwoot.getContact(mergeeId)]);
    if (!base || !mergee) return null;
    return { base, mergee };
  }

  function sameIdentity(a, b) {
    const phoneA = duplicates.normalizePhone(a.phone_number);
    const emailA = duplicates.normalizeEmail(a.email);
    return Boolean((phoneA && phoneA === duplicates.normalizePhone(b.phone_number)) || (emailA && emailA === duplicates.normalizeEmail(b.email)));
  }

  async function handlePreview(req, res, url) {
    const who = await staff(req, res, url.searchParams.get('account_id'));
    if (!who) return undefined;
    const baseId = toPositiveInt(url.searchParams.get('base'));
    const mergeeId = toPositiveInt(url.searchParams.get('mergee'));
    if (!baseId || !mergeeId || baseId === mergeeId) return fail(res, 400, 'bad_request');
    try {
      const pair = await loadPair(baseId, mergeeId);
      if (!pair) return fail(res, 404, 'contact_not_found');
      const [baseConversations, mergeeConversations] = await Promise.all([chatwoot.listContactConversations(baseId), chatwoot.listContactConversations(mergeeId)]);
      return send(res, 200, {
        sameIdentity: sameIdentity(pair.base, pair.mergee),
        ...duplicates.previewMerge({ base: pair.base, mergee: pair.mergee, baseConversations: baseConversations.length, mergeeConversations: mergeeConversations.length })
      });
    } catch (err) {
      log('warn', { msg: 'duplicates: preview failed', error: err.message });
      return fail(res, 502, 'chatwoot_unreachable');
    }
  }

  async function handleMerge(req, res) {
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    const body = await readJsonBody(req);
    if (body.error) return fail(res, body.status, body.error);
    const who = await staff(req, res, body.value.account_id);
    if (!who) return undefined;
    const baseId = toPositiveInt(body.value.base_contact_id);
    const mergeeId = toPositiveInt(body.value.mergee_contact_id);
    if (!baseId || !mergeeId || baseId === mergeeId) return fail(res, 400, 'bad_request');
    try {
      const pair = await loadPair(baseId, mergeeId);
      if (!pair) return fail(res, 404, 'contact_not_found');
      // Only two contacts that really share a phone or an e-mail may be merged here.
      if (!sameIdentity(pair.base, pair.mergee)) return fail(res, 422, 'not_duplicates');
      await chatwoot.mergeContacts(baseId, mergeeId);
      cache = null;
      audit.record('contact_merged', who.email, `Merged contact #${mergeeId} (${pair.mergee.name || 'no name'}) into #${baseId} (${pair.base.name || 'no name'})`);
      log('info', { msg: 'duplicates: contacts merged', by: who.email, base_contact_id: baseId, mergee_contact_id: mergeeId });
      return send(res, 200, { ok: true, baseContactId: baseId, mergedContactId: mergeeId });
    } catch (err) {
      log('warn', { msg: 'duplicates: merge failed', error: err.message, status: err.status || null });
      return fail(res, err.status === 404 ? 404 : 502, err.status === 404 ? 'contact_not_found' : 'merge_failed');
    }
  }

  async function handle(req, res, url) {
    if (url.pathname === MERGE) return handleMerge(req, res);
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
    if (url.pathname === PERFORMANCE) return handlePerformance(req, res, url);
    if (url.pathname === PREVIEW) return handlePreview(req, res, url);
    return handleList(req, res, url);
  }

  return { handles, handle };
}

module.exports = { PERFORMANCE, DUPLICATES, PREVIEW, MERGE, handles, createPeopleRoutes };

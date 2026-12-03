// Duplicate contact finder (/panel/duplicates), administrators and Managers only. Merging is Chatwoot's own contact
// merge, started by the bridge; the first contact of the pair is KEPT, the second is merged into it and deleted.

(function () {
  'use strict';

  const U = window.StaffUi;
  if (!U) return;
  const $ = U.$;
  let accountId = null;
  let pair = null;

  function describe(contact) {
    return `#${contact.id} ${contact.name || '(no name)'}${contact.email ? ` · ${contact.email}` : ''}${contact.phone ? ` · ${contact.phone}` : ''}`;
  }

  function drawGroup(group) {
    const box = document.createElement('div');
    box.className = 'st-brand';
    const title = document.createElement('h3');
    title.textContent = `Same ${group.reasons.join(' and ') || 'contact'} (${group.size} contacts)`;
    box.appendChild(title);
    for (const contact of group.contacts) {
      if (contact.id === group.suggestedBaseId) continue;
      const row = document.createElement('div');
      row.className = 'st-row';
      const text = document.createElement('span');
      text.textContent = `${describe(contact)}  →  merge into  #${group.suggestedBaseId}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'st-btn';
      button.textContent = 'Preview';
      button.addEventListener('click', () => preview(group.suggestedBaseId, contact.id));
      row.append(text, button);
      box.appendChild(row);
    }
    return box;
  }

  async function load() {
    U.setStatus('', '');
    $('preview-card').hidden = true;
    const answer = await U.request('GET', `/panel/api/duplicates?${U.query({ account_id: accountId })}`);
    if (answer.status === 404 || answer.status === 403) return U.showNotFound();
    if (answer.status !== 200 || !answer.body) return U.networkProblem();
    U.show();
    const { groups, scanned, complete } = answer.body;
    $('groups').replaceChildren(...groups.map(drawGroup));
    $('empty').hidden = groups.length > 0;
    $('count').textContent = groups.length ? `(${groups.length})` : '';
    $('scan').textContent = `${scanned} contacts checked${complete ? '.' : ' (only the most recently active ones: the limit was reached).'}`;
  }

  async function preview(baseId, mergeeId) {
    U.setStatus('', '');
    const answer = await U.request('GET', `/panel/api/duplicates/preview?${U.query({ account_id: accountId, base: baseId, mergee: mergeeId })}`);
    if (answer.status !== 200 || !answer.body) return U.setStatus('error', 'The preview could not be loaded.');
    pair = { baseId, mergeeId };
    const body = answer.body;
    const list = $('preview-notes');
    list.replaceChildren();
    for (const line of [`Keep: ${describe(body.keep)} (${body.keepConversations} conversations)`, `Merge and delete: ${describe(body.remove)} (${body.moveConversations} conversations)`, ...body.notes]) {
      const li = document.createElement('li');
      li.textContent = line;
      list.appendChild(li);
    }
    $('preview-warn').textContent = body.sameIdentity ? '' : 'These two contacts do not share a phone or email any more. Merge is refused.';
    $('merge').disabled = !body.sameIdentity;
    $('preview-card').hidden = false;
  }

  async function merge() {
    if (!pair) return;
    $('merge').disabled = true;
    const answer = await U.request('POST', '/panel/api/duplicates/merge', { account_id: accountId, base_contact_id: pair.baseId, mergee_contact_id: pair.mergeeId });
    if (answer.status === 200) {
      U.setStatus('ok', 'Merged.');
      pair = null;
      return load();
    }
    $('merge').disabled = false;
    return U.setStatus('error', answer.status === 422 ? 'These contacts are not duplicates, nothing was merged.' : 'The merge failed. Nothing was changed on this page; reload and check the contacts.');
  }

  U.start((id) => {
    accountId = id;
    $('reload').addEventListener('click', load);
    $('merge').addEventListener('click', merge);
    $('cancel').addEventListener('click', () => { pair = null; $('preview-card').hidden = true; });
    load();
  });
})();

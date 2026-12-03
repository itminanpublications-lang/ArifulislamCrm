// WhatsApp templates and forms (/panel/templates). Opened from the Lead Panel with ?conversation_id=N the page also
// shows the "send" box for that conversation. Everything Meta must approve, and what needs a live test, is in
// docs/orders-journey-people.md.

(function () {
  'use strict';

  const U = window.StaffUi;
  if (!U) return;
  const $ = U.$;
  let accountId = null;
  let conversationId = null;
  let templates = [];

  const ERRORS = {
    window_closed: 'The 24 hour window is closed. Send an approved template instead.',
    template_not_approved: 'Meta has not approved this template yet.',
    wrong_parameter_count: 'The number of values does not match the template.',
    templates_not_configured: 'WhatsApp templates are not set up on the server.',
    meta_auth: 'Meta refused the access token. Ask the server administrator to renew it.',
    not_whatsapp: 'This conversation is not a WhatsApp conversation.',
    rate_limited: 'Too many sends. Wait a little.',
    not_allowed_recipient: 'This number is not allowed to receive messages yet (test number?).',
    bad_name: 'The name may have lower case letters, digits and underscore only.',
    bad_language: 'The language code looks wrong (for example en, bn, en_US).',
    bad_body: 'The text is empty or longer than 1024 characters.',
    bad_variables: 'Variables must be {{1}}, {{2}} ... in order, and not at the very start or end.',
    examples_required: 'Give an example for every {{n}}.',
    bad_buttons: 'At most 3 buttons of 25 characters.',
    bad_flow: 'Give the Flow id (digits) and a button text.',
    invalid_parameter: 'Meta refused the values.'
  };

  const lines = (id) => $(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
  const say = (id, kind, text) => { $(id).className = `st-result ${kind}`; $(id).textContent = text; };
  const explain = (answer) => ERRORS[answer.body && answer.body.error] || (answer.body && answer.body.message) || `Failed (${answer.status || 'network'}).`;

  function drawList() {
    U.fill($('rows'), templates, [(t) => t.name, (t) => t.language, (t) => t.category, (t) => (t.rejectedReason ? `${t.status} (${t.rejectedReason})` : t.status), (t) => t.body]);
    $('empty').hidden = templates.length > 0;
    $('count').textContent = templates.length ? `(${templates.length})` : '';
    const select = $('s-template');
    select.replaceChildren();
    for (const t of templates.filter((x) => x.status === 'APPROVED' && !x.hasMediaHeader)) {
      const option = document.createElement('option');
      option.value = `${t.name}|${t.language}`;
      option.textContent = `${t.name} (${t.language})`;
      select.appendChild(option);
    }
    drawParams();
  }

  function chosen() {
    const [name, language] = $('s-template').value.split('|');
    return templates.find((t) => t.name === name && t.language === language) || null;
  }

  function drawParams() {
    const box = $('s-params');
    box.replaceChildren();
    const t = chosen();
    $('s-preview').textContent = t ? t.body : '';
    for (let i = 1; t && i <= t.variables; i += 1) {
      const label = document.createElement('label');
      label.className = 'st-field-label';
      label.textContent = `Value for {{${i}}}`;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'st-input';
      input.maxLength = 300;
      input.dataset.param = String(i);
      box.append(label, input);
    }
    $('s-send').disabled = !t;
  }

  async function load() {
    U.setStatus('', '');
    const answer = await U.request('GET', `/panel/api/templates?${U.query({ account_id: accountId })}`);
    if (answer.status === 404 || answer.status === 403) return U.showNotFound();
    if (answer.status !== 200 || !answer.body) {
      if (answer.status === 502) {
        U.show();
        return U.setStatus('error', explain(answer));
      }
      return U.networkProblem();
    }
    U.show();
    const body = answer.body;
    $('off-card').hidden = body.enabled !== false;
    if (body.enabled === false) $('off-text').textContent = `WhatsApp templates are off: the server is missing ${(body.missing || []).join(', ')}. Nothing was sent to Meta.`;
    templates = body.templates || [];
    drawList();
    $('create-card').hidden = !(body.staff && body.enabled);
    $('send-card').hidden = !(conversationId && body.enabled && body.canSend);
  }

  async function sendTemplate() {
    const t = chosen();
    if (!t) return;
    const params = [...$('s-params').querySelectorAll('input')].map((input) => input.value.trim());
    if (params.some((p) => !p)) return say('s-result', 'error', 'Fill every value.');
    $('s-send').disabled = true;
    const answer = await U.request('POST', '/panel/api/templates/send', { account_id: accountId, conversation_id: conversationId, name: t.name, language: t.language, params });
    $('s-send').disabled = false;
    return answer.status === 200 ? say('s-result', 'ok', 'Sent.') : say('s-result', 'error', explain(answer));
  }

  async function sendForm(mode) {
    const body = { account_id: accountId, conversation_id: conversationId, mode, text: $('f-text').value.trim() };
    if (mode === 'buttons') body.buttons = lines('f-buttons');
    else { body.flow_id = $('f-flow').value.trim(); body.cta = $('f-cta').value.trim(); }
    const answer = await U.request('POST', '/panel/api/templates/send-form', body);
    return answer.status === 200 ? say('f-result', 'ok', 'Sent.') : say('f-result', 'error', explain(answer));
  }

  async function create() {
    const body = {
      account_id: accountId, name: $('c-name').value.trim(), language: $('c-lang').value.trim(), category: $('c-cat').value,
      body: $('c-body').value.trim(), examples: lines('c-examples'), footer: $('c-footer').value.trim(), buttons: lines('c-buttons')
    };
    const answer = await U.request('POST', '/panel/api/templates/create', body);
    if (answer.status === 200) {
      say('c-result', 'ok', `Submitted. Status: ${answer.body.status}. Meta reviews it; press "Refresh status" later.`);
      return load();
    }
    return say('c-result', 'error', explain(answer));
  }

  U.start((id) => {
    accountId = id;
    const c = Number(new URLSearchParams(window.location.search).get('conversation_id'));
    conversationId = Number.isSafeInteger(c) && c > 0 ? c : null;
    if (conversationId) {
      $('conv').textContent = `#${conversationId}`;
      $('back').href = `/app/accounts/${id}/conversations/${conversationId}`;
    }
    $('reload').addEventListener('click', load);
    $('s-template').addEventListener('change', drawParams);
    $('s-send').addEventListener('click', sendTemplate);
    $('f-send-buttons').addEventListener('click', () => sendForm('buttons'));
    $('f-send-flow').addEventListener('click', () => sendForm('flow'));
    $('c-create').addEventListener('click', create);
    load();
  });
})();

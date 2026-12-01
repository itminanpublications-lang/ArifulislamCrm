'use strict';

// Offline tests for bridge/stage.js (meta_lead_stage -> Meta Conversions API
// for Business Messaging). Run from bridge/:
//   node --test test/stage.test.js
//
// Nothing here touches the network. The global fetch is replaced with a
// function that throws, and the Meta send, the dataset lookup and the Chatwoot
// API calls are replaced with recorders before any test runs.
//
// The fake payloads copy the shape of a real Chatwoot v4.20.2
// conversation_updated webhook:
//   app/listeners/webhook_listener.rb  #conversation_updated
//     payload = conversation.webhook_data.merge(event:, changed_attributes:)
//   app/presenters/conversations/event_data_presenter.rb  #webhook_data
//     id (display_id), inbox_id, channel, contact_inbox, labels,
//     custom_attributes, meta.sender (the contact), account { id, name }, ...
//   app/listeners/base_listener.rb  #extract_changed_attributes
//     changed_attributes.map { |k, v| { k => { previous_value: v[0], current_value: v[1] } } }
// so changed_attributes is an ARRAY of one-key objects, not a single object.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// --- environment: must be set before stage.js and its imports load --------

const PAGE_ID = '100000000000001';
const WABA_ID = '200000000000002';
const MESSENGER_INBOX = 7;
const WHATSAPP_INBOX = 3;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stage-test-'));
process.on('exit', () => fs.rmSync(stateDir, { recursive: true, force: true }));
process.env.STATE_FILE = path.join(stateDir, 'sent.json');
process.env.STAGE_CAPI_ENABLED = 'true';
process.env.DRY_RUN = 'false';
process.env.PAGE_ID = PAGE_ID;
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = WABA_ID;
process.env.MESSENGER_INBOX_IDS = String(MESSENGER_INBOX);
delete process.env.PURCHASE_CURRENCY;
delete process.env.META_TEST_EVENT_CODE;

globalThis.fetch = async () => {
  throw new Error('network access is disabled in tests');
};

const capi = require('../capi');
const cw = require('../chatwoot');
const stage = require('../stage');

// --- recorders in place of every outside call ----------------------------

const ACCOUNT_ID = 1;
const CONTACT_ID = 501;
const PSID = 'PSID-TEST-0001';
const CTWA_CLID = 'CTWA-CLID-TEST-0001';
const DATASET_ID = 'TEST-DATASET';

const calls = { send: [], notes: [], contactInboxes: [] };

capi.send = async (datasetId, body) => {
  calls.send.push({ datasetId, body });
  return { ok: true, status: 200, response: { events_received: 1 } };
};
capi.datasetFor = () => DATASET_ID;

cw.postPrivateNote = async (conversationId, content) => {
  calls.notes.push({ conversationId, content });
  return { id: 1 };
};
cw.getContactInboxes = async (contactId) => {
  calls.contactInboxes.push(contactId);
  return [{ source_id: PSID, inbox: { id: MESSENGER_INBOX } }];
};

const logs = [];
const log = (level, fields) => logs.push({ level, ...fields });

// Tests in one file run one after another, so shared recorders are safe.
function reset() {
  calls.send.length = 0;
  calls.notes.length = 0;
  calls.contactInboxes.length = 0;
  logs.length = 0;
}

// --- payload builders -----------------------------------------------------

let lastConversationId = 100;
const newConversationId = () => ++lastConversationId;

const UPDATED_AT_CHANGE = {
  updated_at: { previous_value: '2026-12-01T10:00:00.000Z', current_value: '2026-12-01T10:05:00.000Z' }
};

function contact(customAttributes) {
  return {
    additional_attributes: {},
    custom_attributes: customAttributes || {},
    email: null,
    id: CONTACT_ID,
    identifier: null,
    name: 'Test Customer',
    phone_number: '+8801700000000',
    thumbnail: '',
    blocked: false,
    contact_type: 'lead',
    type: 'contact'
  };
}

function inboxFields(channel) {
  if (channel === 'messenger') {
    return { inbox_id: MESSENGER_INBOX, channel: 'Channel::FacebookPage', source_id: PSID };
  }
  return { inbox_id: WHATSAPP_INBOX, channel: 'Channel::Whatsapp', source_id: '8801700000000' };
}

function conversationUpdated({ id, channel = 'whatsapp', labels = [], currentAttrs, contactAttrs, changed }) {
  const inbox = inboxFields(channel);
  const now = Math.floor(Date.now() / 1000);
  return {
    event: 'conversation_updated',
    additional_attributes: {},
    anonymous_caller: false,
    can_reply: true,
    channel: inbox.channel,
    contact_inbox: {
      id: 900,
      contact_id: CONTACT_ID,
      inbox_id: inbox.inbox_id,
      source_id: inbox.source_id,
      hmac_verified: false
    },
    id,
    inbox_id: inbox.inbox_id,
    messages: [],
    labels,
    meta: {
      sender: contact(contactAttrs),
      assignee: null,
      assignee_type: null,
      team: null,
      hmac_verified: false
    },
    status: 'open',
    custom_attributes: currentAttrs,
    snoozed_until: null,
    unread_count: 0,
    first_reply_created_at: null,
    priority: null,
    waiting_since: 0,
    agent_last_seen_at: now,
    contact_last_seen_at: 0,
    last_activity_at: now,
    last_message_at: now,
    timestamp: now,
    created_at: now - 3600,
    updated_at: now,
    account: { id: ACCOUNT_ID, name: 'Test Account' },
    changed_attributes: changed
  };
}

// The stage was changed in the conversation sidebar: custom_attributes is the
// real change, plus updated_at, which Rails always touches.
function stageChange({ id, from, to, channel, extraAttrs = {}, contactAttrs }) {
  const previousAttrs = { ...extraAttrs };
  if (from !== undefined) previousAttrs.meta_lead_stage = from;
  const currentAttrs = { ...extraAttrs, meta_lead_stage: to };
  return conversationUpdated({
    id,
    channel,
    currentAttrs,
    contactAttrs,
    changed: [
      { custom_attributes: { previous_value: previousAttrs, current_value: currentAttrs } },
      UPDATED_AT_CHANGE
    ]
  });
}

// --- tests ----------------------------------------------------------------

test('reads meta_lead_stage from the changed_attributes array Chatwoot sends', () => {
  const payload = stageChange({ id: newConversationId(), to: 'Intake' });
  assert.equal(stage.extractStageChange(payload), 'Intake');
});

test('Intake -> LeadSubmitted (WhatsApp, ctwa_clid from the conversation)', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } }),
    'delivery-intake',
    log
  );

  assert.equal(outcome, 'sent');
  assert.equal(calls.send.length, 1);
  const { datasetId, body } = calls.send[0];
  assert.equal(datasetId, DATASET_ID);
  assert.equal(body.data.length, 1);
  const event = body.data[0];
  assert.equal(event.event_name, 'LeadSubmitted');
  assert.equal(event.action_source, 'business_messaging');
  assert.equal(event.messaging_channel, 'whatsapp');
  assert.equal(event.event_id, `cw-${ACCOUNT_ID}-${id}-stage-intake`);
  assert.deepEqual(event.user_data, { whatsapp_business_account_id: WABA_ID, ctwa_clid: CTWA_CLID });
  assert.equal(event.custom_data, undefined);
  assert.equal(calls.notes.length, 0);
});

test('Qualified -> QualifiedLead (Messenger, page_id + PSID)', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, from: 'Intake', to: 'Qualified', channel: 'messenger' }),
    'delivery-qualified',
    log
  );

  assert.equal(outcome, 'sent');
  assert.equal(calls.send.length, 1);
  const event = calls.send[0].body.data[0];
  assert.equal(event.event_name, 'QualifiedLead');
  assert.equal(event.action_source, 'business_messaging');
  assert.equal(event.messaging_channel, 'messenger');
  assert.deepEqual(event.user_data, { page_id: PAGE_ID, page_scoped_user_id: PSID });
  assert.equal(event.custom_data, undefined);
});

test('Converted with order_value_bdt -> Purchase with value and currency BDT', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({
      id,
      from: 'Qualified',
      to: 'Converted',
      channel: 'whatsapp',
      extraAttrs: { ctwa_clid: CTWA_CLID },
      contactAttrs: { order_value_bdt: 1500 }
    }),
    'delivery-converted',
    log
  );

  assert.equal(outcome, 'sent');
  assert.equal(calls.send.length, 1);
  const event = calls.send[0].body.data[0];
  assert.equal(event.event_name, 'Purchase');
  assert.deepEqual(event.custom_data, { value: 1500, currency: 'BDT' });
  assert.equal(calls.notes.length, 0);
});

test('Converted without order_value_bdt -> nothing sent, private note posted', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({
      id,
      from: 'Qualified',
      to: 'Converted',
      channel: 'whatsapp',
      extraAttrs: { ctwa_clid: CTWA_CLID },
      contactAttrs: {}
    }),
    'delivery-converted-no-value',
    log
  );

  assert.equal(outcome, 'purchase_no_value');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notes.length, 1);
  assert.equal(calls.notes[0].conversationId, id);
  assert.match(calls.notes[0].content, /order_value_bdt/);
});

for (const noEventStage of ['Lost', 'Not qualified']) {
  test(`${noEventStage} -> no event`, async () => {
    reset();
    const id = newConversationId();
    const outcome = await stage.handleStageChange(
      stageChange({
        id,
        from: 'Intake',
        to: noEventStage,
        channel: 'whatsapp',
        extraAttrs: { ctwa_clid: CTWA_CLID },
        contactAttrs: { order_value_bdt: 1500 }
      }),
      'delivery-no-event',
      log
    );

    assert.equal(outcome, 'no_event_for_stage');
    assert.equal(calls.send.length, 0);
    assert.equal(calls.notes.length, 0);
  });
}

test('same stage twice (same webhook delivered again) -> sent once', async () => {
  reset();
  const id = newConversationId();
  const payload = stageChange({ id, from: 'Intake', to: 'Qualified', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } });

  const first = await stage.handleStageChange(payload, 'delivery-a', log);
  const second = await stage.handleStageChange(payload, 'delivery-b', log);

  assert.deepEqual([first, second], ['sent', 'already_sent']);
  assert.equal(calls.send.length, 1);
});

test('same stage twice (moved away and back) -> sent once', async () => {
  reset();
  const id = newConversationId();
  const attrs = { ctwa_clid: CTWA_CLID };
  const outcomes = [
    await stage.handleStageChange(stageChange({ id, to: 'Intake', extraAttrs: attrs }), 'd1', log),
    await stage.handleStageChange(stageChange({ id, from: 'Intake', to: 'Lost', extraAttrs: attrs }), 'd2', log),
    await stage.handleStageChange(stageChange({ id, from: 'Lost', to: 'Intake', extraAttrs: attrs }), 'd3', log)
  ];

  assert.deepEqual(outcomes, ['sent', 'no_event_for_stage', 'already_sent']);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].body.data[0].event_name, 'LeadSubmitted');
});

test('label change alone -> nothing sent, even with a stage already set', async () => {
  reset();
  const id = newConversationId();
  const payload = conversationUpdated({
    id,
    channel: 'whatsapp',
    labels: ['kotha-hoyeche', 'confirmed'],
    currentAttrs: { meta_lead_stage: 'Converted', ctwa_clid: CTWA_CLID },
    contactAttrs: { order_value_bdt: 1500 },
    changed: [
      { label_list: { previous_value: ['kotha-hoyeche'], current_value: ['kotha-hoyeche', 'confirmed'] } },
      UPDATED_AT_CHANGE
    ]
  });

  const outcome = await stage.handleStageChange(payload, 'delivery-label', log);

  assert.equal(outcome, 'no_stage_change');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notes.length, 0);
});

test('another conversation attribute changes, stage unchanged -> nothing sent', async () => {
  reset();
  const id = newConversationId();
  const before = { meta_lead_stage: 'Qualified', follow_up_date: '2026-12-01' };
  const after = { meta_lead_stage: 'Qualified', follow_up_date: '2026-12-05' };
  const payload = conversationUpdated({
    id,
    channel: 'whatsapp',
    currentAttrs: after,
    changed: [{ custom_attributes: { previous_value: before, current_value: after } }, UPDATED_AT_CHANGE]
  });

  const outcome = await stage.handleStageChange(payload, 'delivery-other-attr', log);

  assert.equal(outcome, 'no_stage_change');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notes.length, 0);
});

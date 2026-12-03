'use strict';

// Minimal Chatwoot API client for the follow-up reminder job.
//
// Two tokens, deliberately kept apart:
//
//   CHATWOOT_BOT_TOKEN   - the "Follow-up Bot" agent bot. Every WRITE goes
//                          through it, so the private note is authored by the
//                          bot rather than by a person.
//   CHATWOOT_ADMIN_TOKEN - the dedicated "Automation" administrator user.
//                          Used only for READS: searching conversations,
//                          reading contacts, and the page_id of a Messenger
//                          inbox. An agent bot token cannot search:
//                          BOT_ACCESSIBLE_ENDPOINTS in
//                          app/controllers/concerns/access_token_auth_helper.rb
//                          allows a bot show/toggle_status/custom_attributes,
//                          messages#create and labels#index|create, but not
//                          conversations#filter or #index.
//
// Each function hard-codes which token it uses, so the two cannot be mixed up
// by a caller. getConversationAsAgent (below) is the one exception to "tokens":
// it forwards a logged-in agent's own session headers instead.

const BASE = (process.env.CHATWOOT_BASE_URL || 'http://rails:3000').replace(/\/+$/, '');
const ACCOUNT_ID = Number(process.env.CHATWOOT_ACCOUNT_ID || 1);
const ADMIN_TOKEN = process.env.CHATWOOT_ADMIN_TOKEN || '';
const BOT_TOKEN = process.env.CHATWOOT_BOT_TOKEN || '';
const TIMEOUT_MS = Number(process.env.CHATWOOT_TIMEOUT_MS || 15000);

const hasAdminToken = Boolean(ADMIN_TOKEN);
const hasBotToken = Boolean(BOT_TOKEN);

class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

async function request(method, path, { token, body } = {}) {
  if (!token) throw new ApiError(`no token configured for ${method} ${path}`, 0, null);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        api_access_token: token,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
  } catch (err) {
    throw new ApiError(`${method} ${path} failed: ${err.message}`, 0, null);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // Rails renders a 500 as HTML, which is still worth keeping for the log.
      parsed = text.slice(0, 600);
    }
  }

  if (!res.ok) throw new ApiError(`${method} ${path} -> HTTP ${res.status}`, res.status, parsed);
  return parsed;
}

const acc = () => `/api/v1/accounts/${ACCOUNT_ID}`;

// --- search: the Automation user's token ---------------------------------

// Conversations whose follow_up_date is strictly before `exclusiveUpperDate`
// (an ISO yyyy-mm-dd string). Chatwoot offers only is_less_than /
// is_greater_than on a date attribute, so "today or earlier" is expressed as
// "< tomorrow". The SQL it builds is
//   (conversations.custom_attributes ->> 'follow_up_date')::date < $1
// a plain DATE comparison with no timezone of its own, which is why the caller
// decides what "today" means.
//
// Response shape is { meta: {...}, payload: [...] } - filter.json.jbuilder has
// no `data` wrapper, unlike index.json.jbuilder.
async function filterByFollowUpDateBefore(exclusiveUpperDate, page) {
  return request('POST', `${acc()}/conversations/filter?page=${page}`, {
    token: ADMIN_TOKEN,
    body: {
      payload: [
        {
          attribute_key: 'follow_up_date',
          filter_operator: 'is_less_than',
          values: [exclusiveUpperDate],
          query_operator: null,
          custom_attribute_type: 'conversation_attribute'
        }
      ]
    }
  });
}

// Used only when the filter above fails. conversations#index does NOT cast
// custom_attributes to ::date, so it still answers when one bad value has
// poisoned the filter query - which is how the offending conversation gets
// named in the log. Response shape is { data: { meta, payload } }.
async function listConversations(page) {
  return request('GET', `${acc()}/conversations?status=all&page=${page}`, { token: ADMIN_TOKEN });
}

// --- writes: the Follow-up Bot's token -----------------------------------

// Reopens a resolved or snoozed conversation. Setting the status to open also
// clears snoozed_until, via `self.snoozed_until = nil unless snoozed?` in
// app/models/conversation.rb.
async function reopen(displayId) {
  return request('POST', `${acc()}/conversations/${displayId}/toggle_status`, {
    token: BOT_TOKEN,
    body: { status: 'open' }
  });
}

async function getLabels(displayId) {
  const out = await request('GET', `${acc()}/conversations/${displayId}/labels`, { token: BOT_TOKEN });
  return (out && out.payload) || [];
}

// NOTE: Chatwoot REPLACES the whole label list here - LabelConcern#create calls
// model.update_labels(labels). The full list must be sent back, not just the
// new one, or every existing label is dropped.
async function setLabels(displayId, labels) {
  return request('POST', `${acc()}/conversations/${displayId}/labels`, {
    token: BOT_TOKEN,
    body: { labels }
  });
}

// A private note. Chatwoot itself guarantees this never reaches the customer:
// Base::SendOnChannelService#invalid_message? returns true for a private
// message, and Message#email_notifiable_message? returns false for one.
// IMPORTANT: `merge: true` is not optional. ConversationCustomAttributesConcern
// REPLACES the whole custom_attributes hash without it, which would wipe
// follow_up_date and follow_up_note and silently break the reminder job.
async function setConversationCustomAttributes(displayId, attributes) {
  return request('POST', `${acc()}/conversations/${displayId}/custom_attributes`, {
    token: BOT_TOKEN,
    body: { custom_attributes: attributes, merge: true }
  });
}

async function postPrivateNote(displayId, content) {
  return request('POST', `${acc()}/conversations/${displayId}/messages`, {
    token: BOT_TOKEN,
    body: { content, message_type: 'outgoing', private: true }
  });
}

// --- contacts: the Automation user's token -------------------------------
//
// contacts#show and contacts#update are NOT on the agent-bot allowlist, so
// these two have to use the admin token.

async function getContact(contactId) {
  const out = await request('GET', `${acc()}/contacts/${contactId}`, { token: ADMIN_TOKEN });
  return (out && out.payload) || null;
}

// Unlike the conversation endpoint above, this one merges server side:
// ContactsController#contact_custom_attributes does
// @contact.custom_attributes.merge(...), so other attributes survive.
async function updateContactCustomAttributes(contactId, attributes) {
  return request('PATCH', `${acc()}/contacts/${contactId}`, {
    token: ADMIN_TOKEN,
    body: { custom_attributes: attributes }
  });
}

// --- inboxes: the Automation user's token --------------------------------
//
// Used only to read the Facebook page_id of a Messenger inbox. InboxPolicy
// #show? checks Current.user.assigned_inboxes, which for an administrator is
// every inbox of the account (User#assigned_inboxes). The response is the
// inbox object itself with no payload wrapper
// (api/v1/accounts/inboxes/show.json.jbuilder); a Facebook Page inbox carries
// `page_id`. Do not call this for a WhatsApp inbox: for an administrator that
// response includes provider_config, which holds the WhatsApp API key.
async function getInbox(inboxId) {
  return request('GET', `${acc()}/inboxes/${inboxId}`, { token: ADMIN_TOKEN });
}

// The conversation of a WhatsApp customer, found from their number (digits with the country
// code), for an incoming call. The contact must match the number EXACTLY. If `inboxId` is
// given only that inbox counts. Returns { accountId, conversationId } (the most recently
// active one) or null. Reads only (the Automation user's token).
async function findWhatsappConversation(waId, inboxId = null) {
  const found = await request('GET', `${acc()}/contacts/search?q=${encodeURIComponent(waId)}`, { token: ADMIN_TOKEN });
  const contacts = (found && found.payload) || [];
  let best = null;
  for (const contact of contacts.slice(0, 5)) {
    if (String(contact.phone_number || '').replace(/D/g, '') !== waId) continue;
    const list = await request('GET', `${acc()}/contacts/${contact.id}/conversations`, { token: ADMIN_TOKEN });
    for (const conversation of (list && list.payload) || []) {
      if (inboxId && conversation.inbox_id !== inboxId) continue;
      const at = Number(conversation.last_activity_at || conversation.timestamp || 0);
      if (!best || at > best.at) best = { conversationId: conversation.id, inboxId: conversation.inbox_id ?? null, at };
    }
  }
  return best ? { accountId: ACCOUNT_ID, conversationId: best.conversationId, inboxId: best.inboxId } : null;
}

// --- the logged-in agent's own session ---------------------------------------
//
// A different kind of credential from the two tokens above, used ONLY by
// panel-api.js: the agent's own devise-token-auth headers, forwarded exactly as
// the browser sent them. Chatwoot itself decides whether THAT agent may see the
// conversation (ConversationPolicy#show?), so the bridge needs no admin power to
// answer "may this person act on this conversation" and nothing is stored.
//
// Returns { status, body } and never throws: 200 = allowed, 401/403 = the
// session is not valid or not allowed, 404 = no such conversation, 0 = Chatwoot
// could not be reached.
async function getConversationAsAgent(session, conversationId, fetchImpl = fetch) {
  const headers = {
    'access-token': session.accessToken,
    client: session.client,
    uid: session.uid,
    'token-type': session.tokenType || 'Bearer',
    accept: 'application/json'
  };
  if (session.expiry) headers.expiry = session.expiry;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${BASE}${acc()}/conversations/${conversationId}`, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// The inboxes THIS agent may see, asked with the agent's own session headers (Chatwoot answers
// with InboxPolicy::Scope: an agent gets the inboxes they belong to). Returns { status, body }
// and never throws: 200 = ok, 401/403 = the session is not valid, 0 = Chatwoot not reachable.
async function getInboxesAsAgent(session, fetchImpl = fetch) {
  const headers = {
    'access-token': session.accessToken,
    client: session.client,
    uid: session.uid,
    'token-type': session.tokenType || 'Bearer',
    accept: 'application/json'
  };
  if (session.expiry) headers.expiry = session.expiry;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${BASE}${acc()}/inboxes`, { method: 'GET', headers, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// The logged-in agent's own profile (GET /api/v1/profile), asked with that agent's session headers. Its
// accounts[] list carries the agent's role per account (administrator / agent). Returns { status, body }
// and never throws: 200 = ok, 401/403 = the session is not valid, 0 = Chatwoot not reachable.
async function getProfileAsAgent(session, fetchImpl = fetch) {
  const headers = {
    'access-token': session.accessToken,
    client: session.client,
    uid: session.uid,
    'token-type': session.tokenType || 'Bearer',
    accept: 'application/json'
  };
  if (session.expiry) headers.expiry = session.expiry;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${BASE}/api/v1/profile`, { method: 'GET', headers, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// --- reads for the order / performance / duplicate pages ------------------------------------------------

// The messages of one conversation, asked with THE AGENT'S OWN session (Chatwoot decides whether they may see it).
// Same answer shape as above: { status, body }, never throws.
// Chatwoot answers the newest 20; pass `before` (a message id) for the 20 older than it.
async function getMessagesAsAgent(session, conversationId, { before = null, fetchImpl = fetch } = {}) {
  const headers = {
    'access-token': session.accessToken,
    client: session.client,
    uid: session.uid,
    'token-type': session.tokenType || 'Bearer',
    accept: 'application/json'
  };
  if (session.expiry) headers.expiry = session.expiry;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${BASE}${acc()}/conversations/${conversationId}/messages${before ? `?before=${Number(before)}` : ''}`, { method: 'GET', headers, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// The agents of the account (id, name, email, role). The Automation user's token (read only).
async function listAgents() {
  const out = await request('GET', `${acc()}/agents`, { token: ADMIN_TOKEN });
  return Array.isArray(out) ? out : [];
}

// Chatwoot's own per-agent summary report: conversations, resolved, average first response time (seconds).
// `since` / `until` are unix seconds. v2 API, the Automation user's token (read only).
async function getAgentSummaryReport(since, until) {
  const out = await request('GET', `/api/v2/accounts/${ACCOUNT_ID}/summary_reports/agent?since=${since}&until=${until}&business_hours=false`, { token: ADMIN_TOKEN });
  return Array.isArray(out) ? out : [];
}

// One page (15 contacts) of the contact list, newest activity first. The Automation user's token (read only).
async function listContactsPage(page) {
  return request('GET', `${acc()}/contacts?page=${page}&sort=-last_activity_at`, { token: ADMIN_TOKEN });
}

async function listContactConversations(contactId) {
  const out = await request('GET', `${acc()}/contacts/${contactId}/conversations`, { token: ADMIN_TOKEN });
  return (out && out.payload) || [];
}

// Chatwoot's own contact merge (ActionsController#contact_merge, Contact::ContactMergeAction): everything of the
// mergee moves to the base contact and the mergee is deleted. WRITE: the Automation user's token.
async function mergeContacts(baseContactId, mergeeContactId) {
  return request('POST', `${acc()}/actions/contact_merge`, {
    token: ADMIN_TOKEN,
    body: { base_contact_id: baseContactId, mergee_contact_id: mergeeContactId }
  });
}

module.exports = {
  getMessagesAsAgent,
  listAgents,
  getAgentSummaryReport,
  listContactsPage,
  listContactConversations,
  mergeContacts,
  BASE,
  ACCOUNT_ID,
  ADMIN_TOKEN,
  BOT_TOKEN,
  hasAdminToken,
  hasBotToken,
  ApiError,
  filterByFollowUpDateBefore,
  listConversations,
  reopen,
  getLabels,
  setLabels,
  setConversationCustomAttributes,
  postPrivateNote,
  getContact,
  getInbox,
  findWhatsappConversation,
  getConversationAsAgent,
  getInboxesAsAgent,
  getProfileAsAgent,
  updateContactCustomAttributes
};

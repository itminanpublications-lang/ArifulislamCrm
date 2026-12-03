'use strict';

// Duplicate contact finder (/panel/duplicates, administrators and Managers only). Contacts that share a phone
// number or an e-mail address are grouped; a merge is done by Chatwoot's own contact merge API
// (chatwoot.mergeContacts). Pure functions here, the route is panel-people.js.

const MAX_GROUPS = 200;
const MAX_GROUP_SIZE = 10;

// 01712345678 / +8801712345678 / 008801712345678 / 8801712345678 are the same Bangladesh number.
function normalizePhone(value) {
  let digits = String(value === undefined || value === null ? '' : value).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (/^0\d{10}$/.test(digits)) digits = `880${digits.slice(1)}`;
  return digits.length >= 7 && digits.length <= 15 ? digits : '';
}

function normalizeEmail(value) {
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : '';
}

function summary(contact) {
  return {
    id: contact.id,
    name: contact.name || '',
    email: contact.email || '',
    phone: contact.phone_number || '',
    lastActivityAt: contact.last_activity_at || null,
    createdAt: contact.created_at || null
  };
}

// contacts: Chatwoot contact objects. Returns [{ reasons: ['phone'|'email'], contacts: [...] }], biggest groups first.
// Two contacts are in one group when they share a phone OR an e-mail, also through a third contact.
function findDuplicates(contacts) {
  const list = (Array.isArray(contacts) ? contacts : []).filter((c) => c && Number.isInteger(c.id));
  const parent = new Map(list.map((c) => [c.id, c.id]));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    let node = id;
    while (parent.get(node) !== root) {
      const next = parent.get(node);
      parent.set(node, root);
      node = next;
    }
    return root;
  };
  const join = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
  };

  const seen = { phone: new Map(), email: new Map() };
  for (const contact of list) {
    for (const [type, key] of [['phone', normalizePhone(contact.phone_number)], ['email', normalizeEmail(contact.email)]]) {
      if (!key) continue;
      if (seen[type].has(key)) join(seen[type].get(key), contact.id);
      else seen[type].set(key, contact.id);
    }
  }

  const groups = new Map();
  for (const contact of list) {
    const root = find(contact.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(contact);
  }

  const out = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const reasons = [];
    const phones = members.map((c) => normalizePhone(c.phone_number)).filter(Boolean);
    const emails = members.map((c) => normalizeEmail(c.email)).filter(Boolean);
    if (new Set(phones).size < phones.length) reasons.push('phone');
    if (new Set(emails).size < emails.length) reasons.push('email');
    const sorted = members.slice().sort((a, b) => a.id - b.id).slice(0, MAX_GROUP_SIZE);
    out.push({ reasons, suggestedBaseId: sorted[0].id, contacts: sorted.map(summary), size: members.length });
  }
  return out.sort((a, b) => b.size - a.size || a.suggestedBaseId - b.suggestedBaseId).slice(0, MAX_GROUPS);
}

// What a merge does, in words, for the preview box. Nothing is changed by building it.
function previewMerge({ base, mergee, baseConversations, mergeeConversations }) {
  const keep = summary(base);
  const gone = summary(mergee);
  const fills = [];
  if (!keep.email && gone.email) fills.push(`email ${gone.email}`);
  if (!keep.phone && gone.phone) fills.push(`phone ${gone.phone}`);
  return {
    keep,
    remove: gone,
    keepConversations: baseConversations,
    moveConversations: mergeeConversations,
    notes: [
      `Contact #${gone.id} (${gone.name || 'no name'}) will be deleted. Its ${mergeeConversations} conversation(s) move to contact #${keep.id}.`,
      fills.length ? `Contact #${keep.id} has no ${fills.map((f) => f.split(' ')[0]).join(' / ')}; Chatwoot keeps the base contact's own details, so you may need to add ${fills.join(', ')} by hand.` : 'The base contact keeps its own name, email and phone.',
      'This cannot be undone.'
    ]
  };
}

module.exports = { MAX_GROUPS, normalizePhone, normalizeEmail, findDuplicates, previewMerge };

'use strict';

// TASK 14 test harness for lead source capture.
//
// Run INSIDE the bridge container, so CHATWOOT_WEBHOOK_SECRET is read from the
// container's own environment and never has to be passed in or printed:
//
//   Get-Content D:\chatwoot\setup\test_referral_webhook.js -Raw |
//     docker compose -f D:\chatwoot\docker-compose.bridge.yml exec -T bridge node - <scenario>
//
// Scenarios: ad | instagram | post | plain
//
// It builds a synthetic message_created payload in the same shape Chatwoot
// sends (Message#webhook_data plus the event name), signs it exactly as
// Chatwoot does, and posts it to the bridge's own /webhook. That lets the
// referral path be tested without a live WhatsApp Cloud inbox.

const crypto = require('node:crypto');

const scenario = (process.argv[2] || 'ad').toLowerCase();
const SECRET = process.env.CHATWOOT_WEBHOOK_SECRET || '';
if (!SECRET) {
  console.error('CHATWOOT_WEBHOOK_SECRET is not set in this container');
  process.exit(1);
}

// Field names and sample values follow Meta's documented referral object and
// Chatwoot's own fixture in ReferralBubble.story.vue.
const referrals = {
  ad: {
    source_url: 'https://fb.me/2vTESTad',
    source_id: '120210000000012345',
    source_type: 'ad',
    headline: 'Online Marketing Course 2026',
    body: 'Learn to sell on social media from scratch.',
    media_type: 'image',
    ctwa_clid: 'ARAkLkA8rmlFeiCktEJQ_SYNTHETIC_AD',
    welcome_message: { text: 'Hi, I want more info about the course' }
  },
  instagram: {
    source_url: 'https://www.instagram.com/p/CTESTpost/',
    source_id: '120210000000099999',
    source_type: 'ad',
    headline: 'Eid collection out now',
    body: 'Saree and three-piece, free delivery in Dhaka.',
    media_type: 'image',
    ctwa_clid: 'ARAkLkA8rmlFeiCktEJQ_SYNTHETIC_IG',
    welcome_message: { text: 'Ei collection ta dekhte chai' }
  },
  post: {
    source_url: 'https://fb.me/2vTESTpost',
    source_id: '120210000000055555',
    source_type: 'post',
    headline: 'Big news from our team',
    body: 'We are open on Fridays now.',
    ctwa_clid: 'ARAkLkA8rmlFeiCktEJQ_SYNTHETIC_POST'
  },
  plain: null
};

if (!(scenario in referrals)) {
  console.error(`unknown scenario "${scenario}" - use ad | instagram | post | plain`);
  process.exit(1);
}

const referral = referrals[scenario];

const contentAttributes = referral ? { referral } : {};

const payload = {
  event: 'message_created',
  id: 900000 + Math.floor(Math.random() * 1000),
  message_type: 'incoming',
  content: referral ? referral.welcome_message?.text || 'Hello' : 'Just a normal message, no ad',
  content_type: 'text',
  content_attributes: contentAttributes,
  created_at: new Date().toISOString(),
  private: false,
  source_id: `wamid.SYNTHETIC.${scenario}`,
  status: 'sent',
  account: { id: 1, name: 'Amar Shop in bd' },
  inbox: { id: 1, name: 'CAPI Test' },
  conversation: {
    id: 1,
    status: 'open',
    meta: { sender: { id: 1, name: 'CAPI Test Contact' } }
  },
  sender: { id: 1, name: 'CAPI Test Contact', type: 'contact' }
};

const raw = JSON.stringify(payload);
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = crypto.createHmac('sha256', SECRET).update(`${timestamp}.${raw}`).digest('hex');

(async () => {
  const res = await fetch('http://127.0.0.1:3000/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-chatwoot-signature': `sha256=${signature}`,
      'x-chatwoot-timestamp': timestamp,
      'x-chatwoot-delivery': `synthetic-${scenario}-${Date.now()}`
    },
    body: raw
  });
  const text = await res.text();
  console.log(`scenario       : ${scenario}`);
  console.log(`referral sent  : ${referral ? `source_type=${referral.source_type} source_url=${referral.source_url}` : 'none'}`);
  console.log(`bridge replied : HTTP ${res.status} ${text}`);
})().catch((err) => {
  console.error('request failed:', err.message);
  process.exit(1);
});

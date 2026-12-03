// UI tweaks for the Chatwoot dashboard: hides "Upgrade" blocks and shows our
// name instead of "Chatwoot", WITHOUT rebuilding Chatwoot's frontend.
//
// How it is loaded: Chatwoot's installation setting DASHBOARD_SCRIPTS holds
//   <link rel="stylesheet" href="/panel/ui-tweaks.css">
//   <script src="/panel/ui-tweaks.js" defer></script>
// (see docs/dashboard-scripts-ui-tweaks.md). The bridge serves both files under
// /panel/ on the same origin. No secret, no network call, no storage.
//
// What it does, and the limits it keeps:
//   * It only changes the page's chrome. It never touches message text, inputs,
//     textareas, contenteditable editors, code blocks, or conversation cards.
//     Where it is unsure, it leaves the text alone.
//   * "Chatwoot" -> brand name is done two ways:
//       1. exact match of a known interface sentence (the English locale's own
//          sentences that contain the word), on every page;
//       2. any "Chatwoot" word in a text node, but only on settings/login
//          style pages, never on conversation or contact pages.
//     The browser tab title is always changed.
//   * "Upgrade now" style buttons/links are found by their exact label; the
//     smallest self-contained block around them (no form fields) is hidden.
//   * Menu entries that point at paid-only pages, and links to chatwoot.com,
//     docs and GitHub, are hidden (the CSS file does the same before the script runs).
//   * Paywall sentences with no button ("available on the Business plan", "ask your
//     administrator to upgrade", ...) are found by their exact text (PAYWALL_STRINGS)
//     and hidden. No enterprise feature is switched on by any of this.
//
// Pure helpers are exported on window.ArifulUiTweaks (and module.exports) so the
// tests can run them against a small fake page.

(function (root) {
  'use strict';

  const BRAND = 'Ariful Islam CRM';
  const HIDE_CLASS = 'ariful-hide';

  // The English locale's own sentences that contain "Chatwoot" and no markup or
  // placeholder (generated from Chatwoot v4.20.2's dashboard/i18n/locale/en).
  const KNOWN_STRINGS = [ "Audit Logs are trails for events and actions in a Chatwoot System.", "Captain fills parameters from the conversation. Captain does not see a parameter that Chatwoot fills, so a customer cannot change it.", "Chatwoot always sends this value.", "Chatwoot checks the new token with the server before it saves it.", "Chatwoot fills this with the email the customer verified with a one-time code.", "Chatwoot has no TwiML app for this number, so outbound calls cannot be placed.", "Chatwoot integrates with multiple tools and services to improve your team's efficiency. Explore the list below to configure your favorite apps.", "Chatwoot is checking number access and configuring your Meta webhook.", "Chatwoot is setting up the sign-in with the server. Its sign-in page opens in a moment.", "Chatwoot stores it encrypted. Every customer conversation uses this one sign-in, so the server sees calls as coming from your business.", "Chatwoot supports live-chat widgets, Facebook Messenger, WhatsApp, Emails, etc., as channels. If you want to build a custom channel, you can create it using the API channel. To get started, choose one of the channels below.", "Chatwoot will verify these credentials with Meta before applying any changes. If verification fails, the current configuration is left untouched.", "Choose or manage your Chatwoot plan securely in Shopify.", "Choose the provider you want to integrate with Chatwoot.", "Confirm the connection details before reconnecting this inbox. Chatwoot will verify the token, WABA, and phone number with Meta before applying changes.", "Customize the look and feel of your Chatwoot dashboard.", "Disconnect from Chatwoot", "Disconnecting removes the saved credentials from Chatwoot. Uninstall the app in Stripe to revoke its access there.", "Enter the email address you use to log in to Chatwoot to get the password reset instructions.", "Facebook inbox creation is temporarily unavailable due to an API-level issue on Meta’s side, not a problem with Chatwoot. We’re working closely with Meta to resolve it as quickly as possible.", "Filled by Chatwoot from the email the contact confirmed with a one-time code. Captain cannot see or change it in customer conversations.", "Follow these steps to prepare your Meta account and connect your number to Chatwoot.", "From the dropdown below, select the Facebook Page you want to connect to Chatwoot. You can also give a custom name to your inbox for better identification.", "Get started with Chatwoot", "If you previously pasted the Chatwoot snippet into your Shopify theme, remove it before enabling the app embed. In App embeds, turn on Chatwoot chat and save. Send a test message from your storefront and check that it arrives in the selected inbox.", "If you've lost access to both your authenticator app and backup codes, please reach out to Chatwoot support for assistance.", "Inbox setup for Facebook, Instagram, and WhatsApp is temporarily unavailable due to an API-level issue on Meta’s side, not a problem with Chatwoot. We’re working closely with Meta to resolve it as quickly as possible.", "Instagram inbox creation is temporarily unavailable due to an API-level issue on Meta’s side, not a problem with Chatwoot. We’re working closely with Meta to resolve it as quickly as possible.", "Instagram messaging is currently affected by an API-level issue on Meta’s side, not a problem with Chatwoot. Some messages or actions may be delayed or unavailable. We’re working closely with Meta to resolve it as quickly as possible.", "Live chat with Chatwoot", "Login to Chatwoot", "Made with Chatwoot", "PS: By signing in, we only get access to your Page's messages. Your private messages can never be accessed by Chatwoot.", "Powered by Chatwoot", "Provide a token with access to this WhatsApp Business Account when Chatwoot cannot retrieve its message templates. Chatwoot uses this token only for template synchronization.", "Review the Twilio account, sender and webhooks backing this inbox. Anything Chatwoot cannot receive is flagged here", "Set up Chatwoot for your Shopify store", "Sign a Data Processing Agreement between your organization and Chatwoot.", "This message was sent from the native app. Reply from Chatwoot to maintain the message window.", "Twilio has no webhook on this sender, so nothing reaches Chatwoot.", "Uh oh! We could not find any Chatwoot accounts. Please create a new account to continue.", "Unique identifier for Chatwoot as the Service Provider - Configure this in your IdP settings", "Upgrade to continue using Chatwoot", "Use webhooks to receive real-time events from your Chatwoot account.", "Webhook events provide you the realtime information about what's happening in your Chatwoot account. Please enter a valid URL to configure a callback.", "WhatsApp Embedded Signup is temporarily unavailable due to an API-level issue on Meta’s side, not a problem with Chatwoot. Manual setup works only for numbers already connected to WhatsApp Cloud API. Numbers using WhatsApp Business app coexistence are not supported in this flow yet. We’re working closely with Meta to resolve the issue as quickly as possible. Thanks for your patience.", "WhatsApp Embedded Signup is temporarily unavailable due to an API-level issue on Meta’s side, not a problem with Chatwoot. You can use manual setup for eligible Cloud API numbers. We’re working closely with Meta to resolve it as quickly as possible.", "Your Chatwoot subscription is billed and managed securely through Shopify.", "Your Slack workspace is now linked with Chatwoot. However, the integration is currently inactive. To activate the integration and connect a channel to Chatwoot, please click the button below. **Note:** If you are attempting to connect a private channel, add the Chatwoot app to the Slack channel before proceeding with this step.", "Your account has exceeded the usage limits, please upgrade your plan to continue using Chatwoot"];

  // The English dashboard's paywall / upgrade sentences (keys with PAYWALL, UPGRADE, PAID_PLAN_NOTE, premium
  // messages; generated from Chatwoot v4.20.2's dashboard/i18n/locale/en). Matched as the WHOLE text of an
  // element, so a sentence typed by a customer or an agent inside a message is never touched.
  const PAYWALL_STRINGS = [
  "API access tokens are available on paid plans.",
  "Add internal context to every CSAT response with review notes. Capture what really happened, spot patterns faster, and make better decisions from your feedback.",
  "Automatically fill in a company's description, industry, size, location and social profiles from its domain. Available on the Business and Enterprise plans.",
  "Campaign analytics is available on Business and Enterprise plans.",
  "Campaign analytics is available on paid self-hosted plans.",
  "Captain AI is only available in the Enterprise plans.",
  "Captain Tools are only available in Business and Enterprise plans. Please upgrade to Business plan to use the feature.",
  "Captain Tools are only available in the paid plans.",
  "Captain is not available on the free plan, upgrade now to get access to assistants, copilot and more.",
  "Captain is not available on the free plan.",
  "Change or cancel your plan anytime.",
  "Companies is not available on the free plan.",
  "Contact your instance administrator to upgrade.",
  "Create user-friendly self-service portals. Help your users to access the articles and get support 24/7. Please contact your administrator to enable this feature.",
  "Create user-friendly self-service portals. Help your users to access the articles and get support 24/7. Upgrade your subscription to enable this feature.",
  "Custom assignment policies are available on the Business plan",
  "Enrich company profiles on the Business plan",
  "Please reach out to your administrator for the upgrade.",
  "Please upgrade to a paid plan to use this feature.",
  "The SAML SSO feature is only available in the Enterprise plans.",
  "The SLA feature is only available in the Business and Enterprise plans.",
  "The SLA feature is only available in the paid plans.",
  "The custom role feature is only available in the Business and Enterprise plans.",
  "The custom role feature is only available in the paid plans.",
  "The required conversation attributes feature is available on the Business and Enterprise plans.",
  "The required conversation attributes feature is available on the paid plans.",
  "The review notes feature is only available in the Business and Enterprise plans.",
  "Unlock campaign analytics",
  "Upgrade to a paid plan to access advanced features like audit logs, agent capacity, and more.",
  "Upgrade to a paid plan to enforce required attributes before conversation resolution.",
  "Upgrade to a paid plan to translate conversations with Captain or Google Translate.",
  "Upgrade to access balanced assignment and agent capacity management.",
  "Upgrade to add review notes",
  "Upgrade to an Enterprise plan to access SAML single sign-on and other advanced security features.",
  "Upgrade to continue using Chatwoot",
  "Upgrade to create SLAs",
  "Upgrade to create custom roles",
  "Upgrade to enable SAML SSO",
  "Upgrade to the Startups, Business, or Enterprise plan to use webhooks.",
  "Upgrade to track campaign delivery, read status, and failed messages.",
  "Upgrade to use Captain AI",
  "Upgrade to use Companies",
  "Upgrade to use required attributes",
  "Upgrade to use tools with Captain",
  "Upgrade your installation to track campaign delivery, read status, and failed messages.",
  "Upgrade your plan to get access to SAML single sign-on and other advanced features.",
  "Upgrade your plan to get access to advanced features like team management, automations, custom attributes, and more.",
  "Upgrade your plan to get access to our assistants, copilot and more.",
  "Upgrade your plan to group contacts by company, see every conversation with an account and keep company details in one place.",
  "Upgrade your plan to prompt agents to fill required attributes before conversation resolution.",
  "Use webhooks to receive real-time events from your Chatwoot account.",
  "View plans in Shopify",
  "Webhooks are available on paid plans",
  "You can change or cancel your plan anytime",
  "Your account has exceeded the usage limits, please upgrade your plan to continue using Chatwoot"
  ];

  // --- what is never touched -----------------------------------------------

  const BLOCK_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'CODE', 'TITLE']);
  // Message bubbles, rich-text content and editors, and conversation cards.
  const BLOCK_CLASSES = new Set(['message-bubble-container', 'prose', 'ProseMirror', 'ql-editor', 'conversation', 'messageContent']);
  const BLOCK_ATTRS = ['data-message-id'];

  const MAX_CLIMB = 8;
  const MAX_BLOCK_TEXT = 500;

  function attr(el, name) {
    return typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
  }

  function classTokens(el) {
    const raw = typeof el.className === 'string' ? el.className : attr(el, 'class') || '';
    return String(raw).split(/\s+/).filter(Boolean);
  }

  function isEditable(el) {
    if (el.isContentEditable === true) return true;
    const value = attr(el, 'contenteditable');
    return value !== null && value !== undefined && value !== 'false';
  }

  // True when the element itself marks user content or an input.
  function marksContent(el) {
    if (!el || el.nodeType !== 1) return false;
    if (BLOCK_TAGS.has(String(el.tagName).toUpperCase())) return true;
    if (isEditable(el)) return true;
    for (const name of BLOCK_ATTRS) {
      if (attr(el, name) !== null && attr(el, name) !== undefined) return true;
    }
    return classTokens(el).some((token) => BLOCK_CLASSES.has(token));
  }

  // True when the element, or any ancestor, marks user content.
  function isInsideContent(node) {
    let el = node && node.nodeType === 3 ? node.parentNode : node;
    for (let depth = 0; el && depth < 200; depth += 1) {
      if (marksContent(el)) return true;
      el = el.parentNode;
    }
    return false;
  }

  // --- "Chatwoot" -> our name ---------------------------------------------

  const WORD = /\bChatwoot\b/g;

  function norm(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function rebrand(text) {
    return String(text).replace(WORD, BRAND);
  }

  const KNOWN = new Set(KNOWN_STRINGS.map(norm));

  // Pages where the generic replacement is allowed: settings, login and similar.
  // Not on conversation, contact or inbox views, where customers' words live.
  const GENERIC_ROUTE = /^\/(app\/accounts\/\d+\/(settings|captain|campaigns|portals|reports|upgrade)(\/|$)|app\/(login|auth|onboarding)|auth\/|installation\/|super_admin)/;

  function genericAllowed(pathname) {
    return GENERIC_ROUTE.test(String(pathname || ''));
  }

  // Returns the new value for a text node, or null when it should stay as it is.
  function nextText(node, pathname) {
    if (!node || node.nodeType !== 3) return null;
    const value = String(node.nodeValue || '');
    if (value.indexOf('Chatwoot') === -1) return null;
    if (isInsideContent(node)) return null;
    if (KNOWN.has(norm(value)) || genericAllowed(pathname)) return rebrand(value);
    return null;
  }

  // Only attributes that are shown as interface text; never "value".
  const TEXT_ATTRS = ['placeholder', 'title', 'aria-label'];

  function rebrandAttributes(el, pathname) {
    if (!el || el.nodeType !== 1) return;
    const tag = String(el.tagName).toUpperCase();
    const inputLike = tag === 'INPUT' || tag === 'TEXTAREA';
    if (!genericAllowed(pathname)) return;
    if (!inputLike && isInsideContent(el)) return;
    for (const name of TEXT_ATTRS) {
      const value = attr(el, name);
      if (value && value.indexOf('Chatwoot') !== -1) el.setAttribute(name, rebrand(value));
    }
  }

  function rebrandTitle(doc) {
    if (doc && typeof doc.title === 'string' && doc.title.indexOf('Chatwoot') !== -1) {
      doc.title = rebrand(doc.title);
    }
  }

  // --- links and menu entries ------------------------------------------------

  const CHATWOOT_HOST = /^https?:\/\/(([a-z0-9-]+\.)*(chatwoot\.com|chatwoot\.help|chwt\.app)(\/|$|\?|#)|github\.com\/chatwoot(\/|$|\?|#)|discord\.gg\/cJXdrwS)/i;
  // Pages that exist only in paid editions; their menu entries lead to a paywall.
  const PAID_PATHS = /\/(settings\/custom-roles|settings\/sla|settings\/audit-logs|settings\/billing|captain|companies)(\/|$|\?|#)/;

  function hrefOf(el) {
    return String(attr(el, 'href') || '');
  }

  function isUnwantedLink(el) {
    if (!el || el.nodeType !== 1 || String(el.tagName).toUpperCase() !== 'A') return false;
    if (isInsideContent(el)) return false;
    const href = hrefOf(el);
    if (!href) return false;
    if (CHATWOOT_HOST.test(href)) return true;
    // internal links: match on the path only
    return href.charAt(0) === '/' && PAID_PATHS.test(href);
  }

  // --- "Upgrade" blocks --------------------------------------------------------

  const UPGRADE_LABEL = /^(upgrade( now| plan| to [a-z ]+)?|see plans|view plans|view plans in shopify|open billing|upgrade to (business|premium|enterprise))$/i;

  function isUpgradeTrigger(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName).toUpperCase();
    const role = attr(el, 'role');
    if (tag !== 'BUTTON' && tag !== 'A' && role !== 'button') return false;
    if (isInsideContent(el)) return false;
    const label = norm(el.textContent);
    return label.length > 0 && label.length <= 40 && UPGRADE_LABEL.test(label);
  }

  function textLength(el) {
    return norm(el.textContent).length;
  }

  function holdsInputOrContent(el) {
    if (el.nodeType !== 1) return false;
    if (marksContent(el)) return true;
    const kids = el.childNodes || [];
    for (let i = 0; i < kids.length; i += 1) {
      if (holdsInputOrContent(kids[i])) return true;
    }
    return false;
  }

  const STOP_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'ASIDE', 'NAV', 'HEADER', 'FORM', 'SECTION']);

  // The largest small self-contained block around the trigger: no inputs, no
  // user content, short text. Falls back to the trigger itself.
  function blockFor(trigger) {
    let best = trigger;
    let el = trigger.parentNode;
    for (let depth = 0; el && el.nodeType === 1 && depth < MAX_CLIMB; depth += 1) {
      const tag = String(el.tagName).toUpperCase();
      if (STOP_TAGS.has(tag) || attr(el, 'id') === 'app') break;
      if (textLength(el) > MAX_BLOCK_TEXT || holdsInputOrContent(el)) break;
      best = el;
      el = el.parentNode;
    }
    return best;
  }

  // --- paywall sentences -------------------------------------------------------------

  const PAYWALL = new Set(PAYWALL_STRINGS.map(norm));

  function isPaywallText(value) {
    return PAYWALL.has(norm(value));
  }

  // The element to hide for a paywall sentence in a text node: the parent, and its parents while they hold
  // nothing but that sentence. Null when the sentence sits in user content or next to other things.
  function paywallBlockFor(node) {
    if (!node || node.nodeType !== 3 || !isPaywallText(node.nodeValue)) return null;
    if (isInsideContent(node)) return null;
    const text = norm(node.nodeValue);
    let el = node.parentNode;
    if (!el || el.nodeType !== 1) return null;
    let best = null;
    for (let depth = 0; el && el.nodeType === 1 && depth < 4; depth += 1) {
      const tag = String(el.tagName).toUpperCase();
      if (STOP_TAGS.has(tag) || attr(el, 'id') === 'app') break;
      if (norm(el.textContent) !== text || holdsInputOrContent(el)) break;
      best = el;
      el = el.parentNode;
    }
    return best;
  }

  // --- applying -----------------------------------------------------------------------

  function hide(el, hidden) {
    if (!el || !el.classList) return;
    el.classList.add(HIDE_CLASS);
    if (hidden) hidden.add(el);
  }

  function hideLink(link, hidden) {
    hide(link, hidden);
    const parent = link.parentNode;
    if (parent && String(parent.tagName).toUpperCase() === 'LI') hide(parent, hidden);
  }

  // Scan a subtree. `ctx` = { pathname, hidden }.
  function scan(node, ctx) {
    if (!node) return;
    if (node.nodeType === 3) {
      const block = paywallBlockFor(node);
      if (block) {
        hide(block, ctx.hidden);
        return;
      }
      const next = nextText(node, ctx.pathname);
      if (next !== null && next !== node.nodeValue) node.nodeValue = next;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName).toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;

    rebrandAttributes(node, ctx.pathname);
    if (isUnwantedLink(node)) {
      hideLink(node, ctx.hidden);
    } else if (isUpgradeTrigger(node)) {
      hide(blockFor(node), ctx.hidden);
    }

    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i += 1) scan(kids[i], ctx);
  }

  const api = {
    BRAND,
    HIDE_CLASS,
    KNOWN_STRINGS,
    PAYWALL_STRINGS,
    isPaywallText,
    paywallBlockFor,
    isInsideContent,
    genericAllowed,
    nextText,
    rebrand,
    rebrandTitle,
    rebrandAttributes,
    isUnwantedLink,
    isUpgradeTrigger,
    blockFor,
    scan
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ArifulUiTweaks = api;

  // --- start in a real page ------------------------------------------------------------

  const doc = root.document;
  if (!doc || !doc.documentElement || typeof root.MutationObserver !== 'function') return;

  const hidden = new WeakSet();
  const pending = new Set();
  let timer = null;

  function context() {
    return { pathname: root.location ? root.location.pathname : '', hidden };
  }

  function flush() {
    timer = null;
    const nodes = Array.from(pending);
    pending.clear();
    const ctx = context();
    for (const node of nodes) {
      if (node.isConnected !== false) scan(node, ctx);
    }
    rebrandTitle(doc);
  }

  function queue(node) {
    pending.add(node);
    if (timer === null) timer = root.setTimeout(flush, 120);
  }

  const observer = new root.MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        // Vue may rewrite the class attribute of a block we hid: hide it again.
        if (hidden.has(record.target) && !record.target.classList.contains(HIDE_CLASS)) {
          record.target.classList.add(HIDE_CLASS);
        }
      } else if (record.type === 'characterData') {
        queue(record.target);
      } else {
        for (const added of record.addedNodes) queue(added);
      }
    }
  });

  function start() {
    observer.observe(doc.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class']
    });
    queue(doc.documentElement);
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();
})(typeof window !== 'undefined' ? window : globalThis);

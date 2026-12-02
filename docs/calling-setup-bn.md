# WhatsApp কলিং চালু করার ধাপ (বাংলায়)

কলিং **ডিফল্টে বন্ধ** (`WHATSAPP_CALLS_ENABLED=false`)। নিচের সব ধাপ শেষ করে তবেই `true` করুন।
এই ফাইলে লাইভ YAML বদলানো হয়নি; লাইনগুলো আপনি নিজে বসাবেন।

## ১. Meta-তে (developers.facebook.com → আপনার অ্যাপ → WhatsApp)

1. **নম্বরে Calls চালু করুন:** WhatsApp → Configuration (বা Phone numbers) → আপনার নম্বর → **Calls** চালু।
   ব্যবসায়িক নম্বরে calling settings থেকে "Allow voice calls" ধরনের অপশন অন করুন।
2. **Webhook callback URL:** `https://crm.itminanpublications.com/webhooks/whatsapp/<আপনার-ফোন-নম্বর>`
   (এটাই Chatwoot মেসেজের জন্য আগে থেকে ব্যবহার করে; নতুন ঠিকানা লাগবে না)।
   Verify token Chatwoot-এ যেটা আছে সেটাই থাকবে।
3. **Webhook fields সাবস্ক্রাইব:** `messages` এর পাশাপাশি **`calls`** ফিল্ডে Subscribe চাপুন।
4. **App Secret:** App settings → Basic → **App secret** (Show) থেকে কপি করুন।
   এটা কোথাও চ্যাটে বা কোডে লিখবেন না।

## ২. Bridge-এর environment

`docs/bridge-service-snippet.yaml`-এর bridge অংশে এগুলো থাকতে হবে:

```
- WHATSAPP_CALLS_ENABLED=true
- WHATSAPP_ACCESS_TOKEN=<আগের মতোই>
- WHATSAPP_PHONE_NUMBER_ID=<নম্বরের ID>
- WHATSAPP_APP_SECRET=<Meta App secret>
- WHATSAPP_INBOX_ID=<Chatwoot WhatsApp inbox ID>
- CALL_RING_SECONDS=45
```

- `WHATSAPP_APP_SECRET` না থাকলে Meta-র সিগনেচার মেলানো যায় না, তাই কলিং চালু হয় না
  (স্টার্ট-আপ লগে `whatsapp_calls_webhook` লেখা থাকে)।
- ইনকামিং কলের পপআপ ও কল-বাটন তখনই দেখা যাবে যখন `WHATSAPP_CALLS_ENABLED=true`; বন্ধ থাকলে কিছুই দেখা যায় না।

## ৩. Caddy-র সঠিক লাইন

`crm.itminanpublications.com { ... }` ব্লকের ভেতরে, শেষের `handle { reverse_proxy rails:3000 }`-এর **আগে**:

```
    @whatsapp_webhook {
        method POST
        path /webhooks/whatsapp/*
    }
    handle @whatsapp_webhook {
        reverse_proxy bridge:3000 rails:3000 {
            lb_policy first
            lb_try_duration 3s
            lb_try_interval 250ms
            max_fails 1
            fail_duration 10s
        }
    }

    handle /panel/* {
        reverse_proxy bridge:3000 {
            flush_interval -1
        }
    }
```

- bridge বন্ধ থাকলে একই রিকুয়েস্ট rails-এ যায়, তাই মেসেজ হারায় না।
- শুধু POST ধরা হয়; Meta-র যাচাইয়ের GET আগের মতো rails-এ যায়।
- `flush_interval -1` কল-ইভেন্ট (SSE) সঙ্গে সঙ্গে ব্রাউজারে পাঠায়।
- heredoc-এ ডলার চিহ্ন (`$`) দেবেন না।

## ৪. ব্রাউজার ও ড্যাশবোর্ড

- ইনকামিং কল প্রতিটি পেজে ধরতে `DASHBOARD_SCRIPTS`-এ আট লাইন বসান
  (`docs/dashboard-scripts-ui-tweaks.md` দেখুন): `ui-tweaks.css/js`, `call-widget.css`, `logic.js`, `softphone.js`, `call-widget.js` (এবং সাইডবারের জন্য `sidebar.css/js`), ঠিক ওই ক্রমে।
- মাইক্রোফোন শুধু **https** পেজে চলে। প্রথম কলে ব্রাউজার মাইক্রোফোনের অনুমতি চাইবে — "Allow" দিন।
- ক্রেতার কল-অনুমতি (Lead Panel-এর "কল-অনুমতি চান" বাটন) ছাড়া আউটগোয়িং কল হবে না।

## ৫. TURN (ঐচ্ছিক)

ডিফল্টে পাবলিক STUN (`stun:stun.l.google.com:19302`) ব্যবহার হয়; বেশিরভাগ নেটওয়ার্কে এতেই চলে।
কড়া ফায়ারওয়াল/অফিস নেটওয়ার্কে অডিও না এলে নিজের TURN সার্ভার দিন:

```
- WHATSAPP_CALL_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:turn.example.com:3478","username":"<ইউজার>","credential":"<পাসওয়ার্ড>"}]
```

TURN-এর ইউজার/পাসওয়ার্ড ব্রাউজারে যায়, তাই শুধু সীমিত-মেয়াদি বা আলাদা শংসাপত্র দিন।

## ৬. চালু হয়েছে কিনা দেখা

1. bridge রিস্টার্ট দিয়ে লগে `whatsapp_calls_webhook`-এ সমস্যা নেই দেখুন।
2. অন্য ফোন থেকে নম্বরে কল দিন → ড্যাশবোর্ডে পপআপ ও রিংটোন আসবে; "ধরুন" চাপুন।
3. Lead Panel থেকে "WhatsApp কল করুন" চেপে ক্রেতাকে কল দিন (আগে কল-অনুমতি নিতে হবে)।

বন্ধ করতে: `WHATSAPP_CALLS_ENABLED=false` করে bridge রিক্রিয়েট করুন।

## যা যাচাই করা হয়নি

লাইভ Meta অ্যাকাউন্ট, আসল ফোন কল ও অডিও কখনো চালিয়ে দেখা হয়নি। Meta-র ড্যাশবোর্ডের মেনুর নাম সময়ের সাথে বদলায়।

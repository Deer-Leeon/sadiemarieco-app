# A2P 10DLC / Twilio SMS compliance

This document is the source of truth for Sadie Marie’s **transactional appointment SMS** program on Twilio A2P 10DLC. Follow it whenever you change booking opt-in UI, Privacy/Terms, SMS copy, or notification sending logic.

**Brand name (must match Twilio Brand Registration):** `Sadie Marie`  
**Website:** `https://sadiemarie.co`  
**Privacy Policy URL:** `https://sadiemarie.co/privacy`  
**Terms & Conditions URL:** `https://sadiemarie.co/terms`

If the Twilio Brand is registered under a different name (e.g. “Sadie Marie”), either update the Brand to **Sadie Marie** or update every client-facing legal/opt-in surface to that exact registered name. Brand mismatch causes rejection.

---

## Why this exists

Twilio campaign `CMa697b419c00ef6b56989f6f0bf050d1c` was rejected (July 2026) for:

| Code | Meaning |
|------|---------|
| **30908** | Privacy Policy missing / noncompliant (especially mobile non-sharing) |
| **30896** | Opt-in / `message_flow` not clear enough |
| **30882** | Terms don’t meet A2P rules (consent bundled / third-party risk) |
| **Forced consent** | SMS treated as required to complete booking |
| **Brand mismatch** | Privacy/Terms brand ≠ campaign brand |

Do not reintroduce those failure modes.

---

## Non-negotiable rules

### 1. SMS opt-in must be optional (forced-consent ban)

- End users must be able to **complete a booking without** agreeing to SMS.
- Opt-in must be a **separate checkbox**, not implied by:
  - agreeing to Terms of Service
  - submitting the booking form
  - providing a phone number
- Checkbox field: Cal booking field `sms-consent` (`type: boolean`, **`required: false`**).
- Label must state that **consent to texts is not required to book** (email can be collected after Confirm if they skip SMS — never force SMS-only consent).
- Never prefix the label with “Required —” or set `required: true` on `sms-consent`.
- Keep the built-in Cal email field **hidden** on public event types; name + phone + optional SMS are the visible booker fields.

**Code:** `lib/cal-event-studio-defaults.ts` → `STUDIO_BOOKING_FIELDS` / `STUDIO_SMS_CONSENT_LABEL`  
**Backfill after label/required changes:**  
`node --env-file=.env.local scripts/backfill-cal-event-studio-defaults.mjs`

### 2. Do not send SMS without explicit opt-in

Public Cal bookings must only trigger Twilio SMS when `sms-consent` is **explicitly true**.

- Webhook parses `sms-consent` and passes `smsOptIn: true` only when checked.
- If unchecked / missing on a website booking → **no** confirmation SMS, **no** consent-request SMS, and **no** QStash remind / post-visit SMS jobs.
- Consent **email** may still send when a real email is on file and the client has not signed intake yet (email is not A2P SMS).
- Admin manual bookings may pass `smsOptIn: true` (staff-initiated outreach).
- Opted-in clients get two post-visit texts ~30 minutes after a completed visit: a Google review ask first, then the thank-you and book-next text about 15 seconds later. Review asks repeat after later visits while **Ask after every visit** is on. They stop when the client replies REVIEWED to the studio number, or when staff save a star rating. The booking `sms-consent` checkbox stays optional.

**Code:** `lib/legacy-handlers/webhook.js`, `lib/booking-notifications.js`  
**Consent SMS template:** `consent_request` in Admin → SMS Messages (`lib/sms-templates.js`)

### 3. Privacy Policy must include these disclosures

Public page: `public/privacy.html` → `https://sadiemarie.co/privacy`

Required content:

1. **Brand** identified as **Sadie Marie** (same as Twilio Brand).
2. **Optional opt-in** described: checkbox on booking form; phone alone ≠ consent; not required to book/purchase.
3. **Message frequency** (e.g. varies; typically a few messages per booking).
4. **“Message and data rates may apply.”**
5. **STOP / HELP** opt-out / help instructions.
6. **Exact non-sharing statement** (or equivalent that covers mobile **and** messaging consent, third parties **and** affiliates, marketing/promotional):

   > We do not share, sell, or otherwise provide your mobile phone number or messaging consent information to any third parties or affiliates for marketing or promotional purposes.

7. Link to Terms: `https://sadiemarie.co/terms`.

Twilio auto-fails policies that say mobile numbers / consent **are** shared for marketing.

### 4. Terms must not bundle SMS into general agreement

Public page: `public/terms.html` → `https://sadiemarie.co/terms`

Required content:

1. Brand **Sadie Marie**.
2. Clear statement that agreeing to Terms / completing a booking **does not** enroll the user in SMS.
3. Dedicated SMS section describing the **optional** checkbox opt-in on `https://sadiemarie.co`.
4. Frequency, rates, STOP/HELP, “consent is not a condition of purchasing services”.
5. Same mobile / messaging-consent **non-sharing** statement.
6. Link to Privacy: `https://sadiemarie.co/privacy`.

### 5. Opt-in checkbox copy (website message flow)

The Cal boolean label should include, in substance:

- Brand: Sadie Marie  
- What messages: appointment confirmations, reminders, follow-ups  
- Message frequency varies  
- Message and data rates may apply  
- STOP / HELP  
- Consent is not required to book  
- Links: `https://sadiemarie.co/privacy` and `https://sadiemarie.co/terms`

Keep Privacy/Terms as full `https://` URLs so reviewers (and auto-linkification) can verify them on the booking form itself.

### 6. Campaign registration fields (Twilio Console)

When creating or **editing/resubmitting** the campaign (prefer edit, don’t recreate):

| Field | Value |
|-------|--------|
| Use case | Customer Care / transactional appointment messaging (not promotional blast / affiliate) |
| Website | `https://sadiemarie.co` |
| Privacy Policy URL | `https://sadiemarie.co/privacy` |
| Terms URL | `https://sadiemarie.co/terms` |
| Opt-in type | Web form |

**`message_flow` / opt-in description (paste-ready):**

```text
End users opt in on the Sadie Marie website at https://sadiemarie.co when booking an appointment. After selecting a service and time, they reach the booking details form where they may optionally check a separate SMS consent checkbox (not required to complete the booking). The checkbox label states that they agree to receive appointment texts from Sadie Marie (confirmations, reminders, and follow-ups); message frequency varies; message and data rates may apply; reply STOP to opt out or HELP for help; consent is not required to book; and links to https://sadiemarie.co/privacy and https://sadiemarie.co/terms. Providing a phone number alone does not opt the user into SMS. Privacy Policy (https://sadiemarie.co/privacy) states that Sadie Marie does not share, sell, or otherwise provide mobile phone numbers or messaging consent information to any third parties or affiliates for marketing or promotional purposes.
```

Sample messages should identify **Sadie Marie** by name and include opt-out language in at least one sample (e.g. Reply STOP to opt out).

### Sample messages (canonical defaults — editable in admin)

Default bodies live in `lib/sms-templates.js` and can be overridden in Admin → **SMS Messages** (`/admin/sms-messages`). Outbound texts always keep the locked brand prefix and STOP/HELP footer. Keep Twilio campaign samples aligned with the defaults below unless the studio intentionally changes them in admin.

**Opt-in reply** (START / YES / UNSTOP — configure in Twilio Console):

```text
Sadie Marie: You are opted in to appointment messages (confirmations, reminders, and follow-ups). Msg frequency varies. Msg & data rates may apply. Reply HELP for help. Reply STOP to opt out. Privacy: https://sadiemarie.co/privacy
```

**#1 – Confirmation** (sent from `/api/booking/confirm` after card vault):

```text
Sadie Marie: Your [service] is confirmed for [date] at [time]. Manage, reschedule, or cancel: [link]. Msg frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**#2a – 48h reminder (Brow Services)** (`/api/remind` kind=`48h`):

```text
Sadie Marie: Reminder — your [service] is in two days at [time]. Please arrive with clean brows and no makeup. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**#2b – 24h reminder (Lash Services)** (`/api/remind` kind=`24h`):

```text
Sadie Marie: Reminder — your [service] is tomorrow at [time]. Please arrive with clean lashes and no eye makeup. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

(Brows services substitute clean-brows arrival copy in code; lead timing matches reminder emails.)

**#4 – Admin cancel** (`PATCH …/status` → `canceled_by_admin`):

```text
Sadie Marie: Your [service] on [date] at [time] has been canceled. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**#5 – Admin no-show (no charge)**:

```text
Sadie Marie: You were marked as a no-show for your [service] on [date] at [time]. Please reach out if you'd like to rebook. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**#6 – Admin no-show (charged 100%)**:

```text
Sadie Marie: You were marked as a no-show for your [service] on [date] at [time]. A no-show fee of $[amount] was charged to your card on file. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**#7 – Reschedule** (admin dashboard or client via Cal/manage):

```text
Sadie Marie: Your [service] has been rescheduled to [date] at [time]. You'll receive a reminder with pre-arrival instructions before your visit. I'm so excited to see you! Manage, reschedule, or cancel: [link]. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**#8 – Late-change fee (50% of service, 2–24h before start; cancel or reschedule)**:

```text
Sadie Marie: Your [service] on [date] at [time] was canceled or rescheduled. A late-change fee of $[amount] was charged to your card on file. Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

(Under 2 hours uses the no-show charged template at 100% of service cost, for cancel or reschedule.)

**#9 – Post-visit follow-up** (~30 min after a confirmed visit ends; opted-in):

Review ask first, while **Ask after every visit** is on. A reply of REVIEWED to the studio number stops later review asks. STOP and HELP stay with Twilio and do not count as REVIEWED.

```text
Sadie Marie: Hi [firstName]! If you have a moment, a Google review would mean a lot. You can leave one here: [reviewUrl].
Reply REVIEWED and I won't send this link again.
Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

About 15 seconds later, the book-next text. This one still goes after they reply REVIEWED:

```text
Sadie Marie: Hi [firstName]! Thank you for visiting Sadie Marie, I loved having you in! Book your next visit anytime: [siteUrl].
Msg & data rates may apply. Reply STOP to opt out, HELP for help.
```

**Inbound webhook:** On the live Messaging Service (Integration → Incoming Messages) and on the sending phone number, set “A message comes in” to POST `https://www.sadiemarie.co/api/twilio/inbound`. Point it at production, not staging. Deploy the route before saving the webhook.

**Code:** `lib/sms-appointment-copy.js`, `lib/booking-notifications.js`, `lib/legacy-handlers/remind.js`, `lib/legacy-handlers/webhook.js`, admin status/reschedule routes  
**Send timing:** confirmation + QStash schedules run after checkout confirm (not on Cal `BOOKING_CREATED`). Lifecycle SMS only when `appointments.sms_opt_in === true`.

## File map

| Concern | Files |
|---------|--------|
| Checkbox definition | `lib/cal-event-studio-defaults.ts` |
| Push fields to all Cal event types | `scripts/backfill-cal-event-studio-defaults.mjs` |
| Privacy Policy | `public/privacy.html` |
| Terms | `public/terms.html` |
| Footer legal links | `public/index.html` |
| Gate SMS on opt-in | `lib/booking-notifications.js`, `app/api/booking/confirm/route.ts`, `appointments.sms_opt_in` |
| Reminder SMS | `lib/legacy-handlers/remind.js` (48h brows / 24h lashes; only if QStash scheduled after confirm + opt-in) |
| Post-visit SMS | `app/api/qstash/review-request/route.ts` (end+30m thank-you; review ask if `clients.review_request_pending`; Clerk-excluded via `/api/qstash(.*)`) |
| SMS copy defaults + send-time resolve | `lib/sms-appointment-copy.js`, `lib/sms-templates.js` |
| Admin SMS editor | `/admin/sms-messages`, `app/api/admin/sms-messages` |
| Apply studio fields on new services | `app/api/admin/services/route.ts` |

---

## Checklist before shipping SMS-related changes

- [ ] `sms-consent` remains `required: false`
- [ ] Label still says consent is **not required to book**
- [ ] Label still includes frequency, rates, STOP/HELP, Privacy + Terms URLs
- [ ] Privacy still has the **non-sharing** sentence (mobile + messaging consent; third parties + affiliates; marketing/promotional)
- [ ] Privacy/Terms still say phone ≠ SMS consent and Terms agreement ≠ SMS enrollment
- [ ] Brand string is still **Sadie Marie** on Privacy, Terms, SMS bodies, and Twilio Brand
- [ ] Website bookings only send SMS when `sms-consent === true` (stored as `appointments.sms_opt_in`, sent from `/api/booking/confirm`)
- [ ] Confirmation SMS fires after checkout, not on Cal `BOOKING_CREATED`
- [ ] After changing Cal booking fields, ran the **backfill** script
- [ ] If campaign fields / legal URLs changed, update Twilio Console and resubmit the **same** campaign

---

## Related Twilio references

- [Error 30908 – Privacy Policy](https://www.twilio.com/docs/api/errors/30908)
- [Error 30896 – Opt-in / message_flow](https://www.twilio.com/docs/api/errors/30896)
- [Error 30882 – Terms & Conditions](https://www.twilio.com/docs/api/errors/30882)
- A2P campaign approval best practices (Twilio docs / Messaging Policy)

---

## Intake form vs SMS consent

`/consent/[clientId]` and `has_consented` are **treatment / intake** consent (PDF), **not** A2P SMS opt-in. Do not conflate them in UI copy or in Twilio registration.

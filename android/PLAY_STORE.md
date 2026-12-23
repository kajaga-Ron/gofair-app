# Putting GoFair on Google Play

The Android app in this folder opens the GoFair website full screen
(a "Trusted Web Activity"). Every website update reaches the app straight
away; you only upload a new app version if this folder changes.

GitHub builds the app for you (`.github/workflows/android.yml`). Without
signing keys it builds a **test APK** you can install on a phone. With the
keys it also builds the **.aab bundle** that Google Play needs.

## 1. One-off setup (about an hour, plus Google's review)

1. **Google Play developer account**: play.google.com/console, one-time
   US$25 fee, identity check. An organisation account needs a D-U-N-S number.
2. **Signing key (upload key).** The site already trusts the upload key
   with fingerprint `DC:97:96:0E:…:9F:82:67` (see `server.js`, assetlinks).
   Use that same keystore file. If you no longer have it, make a new one on
   your laptop (never in chat or in the code):
   ```
   keytool -genkeypair -v -keystore gofair-upload.jks -alias gofair -keyalg RSA -keysize 2048 -validity 10000
   ```
   and then put its SHA-256 fingerprint
   (`keytool -list -v -keystore gofair-upload.jks`) in `ANDROID_CERT_SHA256` on Render.
   Keep the file and passwords somewhere safe: you need them for every update.
3. **GitHub secrets** (repository → Settings → Secrets and variables → Actions):
   - `ANDROID_KEYSTORE_BASE64`: the keystore file as base64
     (`base64 -w0 gofair-upload.jks` on Linux, `base64 -i gofair-upload.jks` on Mac)
   - `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD`, `ANDROID_KEY_ALIAS` (e.g. `gofair`)
4. **Build:** GitHub → Actions → "Android app" → Run workflow. Download the
   `gofair-play-store-bundle` artifact (the `.aab` file).

## 2. Create the app in Play Console

1. Create app → name **GoFair**, app, free.
2. Upload the `.aab` to **Internal testing** first, add your own Gmail as
   a tester, install it from the link and check it opens without a browser bar.
3. **Play App Signing:** Play Console → Setup → App signing → copy the
   **App signing key certificate SHA-256** and add it to `ANDROID_CERT_SHA256`
   on Render (comma-separate if you add more than one). Without this, the
   Play version shows a browser address bar.
4. Fill in the store listing (text below), content rating questionnaire,
   target audience (18+), and Data safety (below).
5. Privacy policy URL: `https://gofair-app.onrender.com/privacy.html`
6. Account deletion URL: `https://gofair-app.onrender.com/delete-account.html`
   (requests show in Admin → Go-live checklist).
7. New personal developer accounts must run a **closed test with at least 12
   testers for 14 days** before going to Production. Ask drivers and friends.
8. Promote to Production and choose the countries: Uganda, Zambia, Malawi,
   Botswana, Zimbabwe, Rwanda, Kenya, South Sudan, Tanzania, Nigeria, Ghana,
   Mozambique, Namibia.

## 3. Store listing text

**App name (max 30):** GoFair: Fair Rides & Delivery

**Short description (max 80):**
Name your price for rides, deliveries and cargo. Drivers keep more.

**Full description:**

GoFair is the fair way to get around and get things moved, made for Africa.

NAME YOUR PRICE
Offer the fare you think is fair. Nearby drivers accept or send a counter-offer, and you choose. GoFair shows a suggested price based on real local fares, so you know what is reasonable.

MORE THAN RIDES
• Cars and motorbikes for everyday trips
• Parcel delivery, on foot, by bicycle, motorbike or car
• Pickups and trucks for cargo and moving house
• Food and market orders, shared intercity seats, and help around the house

BOOK FOR SOMEONE ELSE
Book a ride for a parent or friend, or send a parcel to someone. They get an SMS with the driver's details.

NO SMARTPHONE? NO PROBLEM
Customers can also book by SMS or USSD from a basic phone.

SAFETY FIRST
Verified drivers with ID and selfie checks, trip start codes, an emergency button, trusted contacts and a safety desk. Women can ask for women drivers.

PAY YOUR WAY
Cash, mobile money or card, depending on your country.

DRIVERS KEEP MORE
GoFair charges drivers a small commission, or nothing at all with a day or week pass. Sign up in the app in minutes.

Available in Uganda, Zambia, Malawi, Botswana, Zimbabwe, Rwanda, Kenya, South Sudan, Tanzania, Nigeria, Ghana, Mozambique and Namibia. Works on slow connections with Data saver.

**Category:** Maps & Navigation (or Travel & Local)

**Graphics you need:** 512×512 icon (`public/icons/icon-512.png`), a
1024×500 feature graphic, and at least 2 phone screenshots (take them on
a phone from the live app).

## 4. Data safety answers (check against your own practice)

| Data | Collected | Shared | Why |
|---|---|---|---|
| Name, phone number | Yes | With the other person on the trip | Account, trips |
| Precise location | Yes (while using the app) | With the matched driver/rider | Matching, navigation, safety |
| Photos (ID, selfie) | Yes, drivers; optional for riders | No | Identity checks, safety |
| Contacts | Only the contacts a user picks | Only to send them trip SMS | Trusted contacts, booking for others |
| Purchase history | Yes | With payment providers | Payments |
| Messages (support chat) | Yes | No | Customer support |
| Voice or sound recordings | Yes, optional: only trip recordings a user chooses to send | No | Safety investigations (deleted after 30 days) |

Data is encrypted in transit (HTTPS). Users can request deletion at the URL above.

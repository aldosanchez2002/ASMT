# aslog.dev

A simple web app that lists every truck in the fleet with its model and current miles. The data comes from Samsara.

## Shop view (main page)

`aslog.dev` opens on the **shop view**, made for mechanics: only the trucks that need work (out of service first, then overdue, then due soon), each a big card listing what's due. Tapping a card opens **Record work** with a **Due on this truck** section at the top (unticked; tap each one that was done), the shop jobs (PM, oil change, …) and repairs. Miles and date are filled in from Samsara and shown as text with a **Change** link; engine hours are hidden here. The save button says what it records ("Save: 4 items on T-23"). **EN | ES** at the top switches the shop view and the form between English and Spanish (remembered per device, `web/i18n.js`); log entries are always saved in English. **Admin** (top right) opens the full app: Trucks, Trailers, Schedules and Service log (`#trucks`, `#trailers`, `#schedules`, `#log`).

### Signals from Samsara

Each sync also saves, on every truck: `faults` (dash lamps: STOP, check engine, emissions, protect, and the active J1939 codes) and `location` (lat/lon, speed, address). `web/signals.js` turns them into what the screens show:

- **STOP lamp** trucks are always listed in the shop view, at the top, even with nothing due. Check-engine and emissions lamps show as badges, and the codes that matter (engine, aftertreatment, brakes, air system; not body/cab computer chatter) show on the card, in the truck popup and at the top of Record work, where a repair can record which codes it fixed (`faultsFixed`). Fault readings older than 7 days are only shown in the popup.
- **In yard**: parked (under 3 mph) within 250 m of the Windermere Ave yard (`SHOP` in `web/signals.js`). Those trucks come right after STOP-lamp trucks in the shop view.
- **No signal**: Samsara hasn't heard from the truck in 3+ days. Admin → Trucks has a **No signal 3+ days** button.

## How it works (and why your Samsara key stays safe)

```
 GitHub Actions (every 12 min)            Firestore               Your site (GitHub Pages)
 ┌───────────────────────────┐   write   ┌──────────┐   read    ┌──────────────────────────┐
 │ scripts/sync-samsara.mjs  │ ────────► │ vehicles │ ◄──────── │ web/  (sign in w/ Google)│
 │ uses SAMSARA_API_KEY      │  (admin)  │ meta     │  (rules)  │ no secrets in this code  │
 └───────────────────────────┘           └──────────┘           └──────────────────────────┘
          ▲ secrets live only in GitHub → Settings → Secrets
```

- The **Samsara key is stored only as a GitHub Secret**. GitHub encrypts it, it never appears in the code or the website, and it doesn't show in Action logs.
- The **website only reads Firestore**. It never writes to it.
- **Prototype mode (current):** anyone with the link can view the list, with no sign-in. To lock it down later, set `requireSignIn = true` in `web/firebase-config.js`, set the `ALLOWED_EMAILS` secret, and restrict reads in the Firestore rules.
- `web/firebase-config.js` holds Firebase's *public* web config. Every Firebase site ships these values to the browser, so they aren't secrets.

## One-time setup

### 1. Create the Firebase project
1. Go to [console.firebase.google.com](https://console.firebase.google.com) → **Add project**.
2. **Build → Firestore Database → Create database**. Choose production mode and a US region.
3. *(Only if you turn on sign-in)* **Build → Authentication → Get started → Sign-in method → Google → Enable**, then add your domain under **Authentication → Settings → Authorized domains**.
4. **Project settings → General → Your apps → Web (`</>`)**: register an app, then copy the config values into `web/firebase-config.js`.
5. **Firestore → Rules**: allow reads of `vehicles` and `meta` (the prototype currently allows anyone to read and write). Rules are managed in the Firebase console, not in this repo.
6. **Project settings → Service accounts → Generate new private key**. This downloads a JSON file. **Don't commit it.** You'll paste it into a GitHub secret next, then delete the file.

### 2. Add GitHub secrets
In the repo: **Settings → Secrets and variables → Actions → New repository secret**

| Name | Value |
|---|---|
| `SAMSARA_API_KEY` | Your Samsara API token (read-only is enough) |
| `SAMSARA_API_KEY_2` | *(Optional)* The token of a second Samsara account under the same administration. Its trucks and trailers are merged in as if they were one account (each doc keeps `samsaraAccount`: 1 or 2). If this key fails, the main fleet still syncs and the log says why. Unit numbers should be different across the two accounts: the sync warns about any name used twice. |
| `FIREBASE_SERVICE_ACCOUNT` | *(Optional)* The entire contents of the service-account JSON file. Without it, the sync writes through Firestore's public API, which only works while your Firestore rules allow public writes. Add it before locking writes down. |
| `ALLOWED_EMAILS` | *(Only if sign-in is on)* Google account(s) allowed to view the site, comma-separated |
| `AS_LOG_KEY` | *(For receipt reading)* A Claude API key from console.anthropic.com (set a monthly spend limit there). The "Read receipts" Action uses it with Claude Sonnet 5.5 to read the receipts the buyer sends (about 2–3¢ a receipt) and match the parts to repairs; without it, receipts stay "Waiting to be read". |

### 3. Run the first sync
**Actions → Sync Samsara to Firestore → Run workflow.** After that it runs every 12 minutes on its own (:03, :15, :27, :39, :51; GitHub may delay a run at busy times). To stay inside Firestore's free daily writes, each run writes only the documents that changed since the last one: it remembers a fingerprint of everything it wrote in `meta/syncState` (`scripts/sync-state.mjs`), doesn't delete what's already gone, classifies duty cycles every 6 hours, and only looks for new baselines or tire starts when a truck is new. You should then see a `vehicles` collection in Firestore.

### 4. Publish the site on your domain
1. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Merge to `main`. The **Deploy site to GitHub Pages** workflow publishes `web/`.
3. **Settings → Pages → Custom domain**: enter your domain and save, then tick **Enforce HTTPS** once it's available.
4. At your domain registrar, add these DNS records:
   - Apex domain (`yourdomain.com`): four `A` records → `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`
   - `www`: a `CNAME` → `<your-github-username>.github.io`

> GitHub Pages on a free account needs a **public** repo. That's fine here, because no secrets or fleet data are in the code. A private repo with Pages needs GitHub Pro.

## Local development

```bash
npm install
SAMSARA_API_KEY=... npm run sync:dry   # prints the fleet table and writes nothing
npm run serve                          # serves web/ locally
```

## Data model

`vehicles/{samsaraVehicleId}`

| Field | Notes |
|---|---|
| `name`, `make`, `model`, `year`, `vin` | From Samsara `/fleet/vehicles` |
| `odometerMiles` | ECU odometer when available, otherwise GPS odometer |
| `odometerSource` | `obd` or `gps` |
| `odometerTime` | When Samsara last got the reading |
| `engineHours` | From the ECU |
| `lastReportedAt` | Last GPS ping from the truck. Trucks silent for 100+ days are skipped and removed from Firestore |
| `scheduleIds` | Maintenance schedules that apply to this truck (engine + chassis + DOT), from the assignment rules |
| `updatedAt` | When the sync last wrote this truck |

`meta/sync`: `lastRun`, `vehicleCount` · `allowedUsers/{email}`: viewer allowlist, used only when sign-in is on (managed by the sync job)

`maintenanceSchedules/{scheduleId}`: one document per manufacturer schedule, with `name`, `category` (`engine` / `chassis` / `regulatory`), `sourceTitle`, `sourceUrl`, and `items[]`. Each item has `id`, `name`, and any of `intervalMiles`, `intervalHours`, `intervalMonths` (whichever comes first), plus optional `firstDueMiles` (one-time or first occurrence), `rangeMiles`, `tasks[]`, and `notes`.

## Maintenance schedules

All schedules live in [`data/maintenance-schedules.json`](data/maintenance-schedules.json), set to the fleet's OTR / normal duty cycle, with the manual each interval came from. The `assignments` section maps trucks to schedules by make, model (contains match) and year range.

The site's **Schedules** tab (`aslog.dev/#schedules`) shows every model/year group, the trucks in it, and the full engine, chassis and DOT schedules with links to the manuals. The groups come from `meta/schedules`, which the sync and `npm run seed:schedules` write from the `assignments` section.

**Fleet setup toggles** (top of the Schedules tab) adjust the schedules for the whole fleet: the oil change interval, frame-mounted fuel filter, extended-life coolant and Valvoline Premium Blue. They're defined in the JSON's `settings` section and saved in `meta/settings`. Schedule items react to them with `onlyWhen` (item only applies when a setting matches) and `variants` (the first variant whose `when` matches overrides the item's fields). **Oil change interval** is the manufacturer's (for approved oil, by duty cycle) or the shop's own (`oilChangeMiles`, entered in thousands of miles): a business override that replaces the manufacturer's miles, hours and months for every engine's oil change and the engine fuel filter changed with it (`resolveItems` in `web/maintenance.js`). Adjusted items are badged in the app.

To change a schedule, edit the JSON and either wait for the next sync or run `npm run seed:schedules`. Both validate the file first and fail with a list of problems if something is off (unknown schedule id, missing interval, and so on). The sync log warns about any active truck that no assignment rule matches.

## Maintenance record PDFs (DOT)

Built for roadside and compliance inspections under 49 CFR Part 396:

- **Truck popup → Download maintenance record (PDF)**: one truck's record with vehicle identification (unit number, year, make, model, VIN, plate, odometer; 396.3(b)(1)), every scheduled service with its interval, last done and next due (the "nature and due date", 396.3(b)(2)), the dated record of work performed from the service log (396.3(b)(3)), and the annual inspection status (396.17).
- **Log tab → Download PDF**: the filtered log as a table; with one truck selected it produces that truck's full record for the chosen period.
- Company name and USDOT number (Fleet setup) print at the top. Items that have only a tracking start point are shown as "Not on record", never as done.
- Each page notes the retention rules: maintenance records 1 year + 6 months after the vehicle leaves your control (396.3), annual inspection reports 14 months (396.21), DVIRs 3 months (396.11).
- PDFs are made in the browser with jsPDF (loaded from cdnjs on first use); see `web/records.js`.

## Trailers

**Trailer miles** come from Samsara GPS (no hubodometers, and most trackers report no odometer): each sync adds up the distance between every trailer's GPS points since the last run (`scripts/trailer-miles.mjs`; hops under 100 m are ignored so parked drift doesn't count) into `trailerMiles/{trailerId}` (`miles`, `startedAt`, `last` point, daily `days`). Miles start at 0 the first time a trailer is seen.

**Tires and repairs.** Trailers only get tire changes and repairs, so there's no schedule, just a log. Tires are tracked by **position**: 8 on a tandem with duals (Axle 1 = front, Left = driver side, Outer/Inner; `web/trailers.js`). A tire's miles are the trailer's miles since the last record that changed that position, or since tracking began ("no record"). **Record trailer work** (shop view button, or a trailer's popup on the Trailers tab) shows a top-down drawing: tap the tires that were changed, and/or describe a repair. Entries go in `serviceLog` with `assetType: 'trailer'` and `tires: ['1LO', …]`, so they also show in the Service log and its PDF. Click a trailer on the Trailers tab for its tire miles and history.


The sync also pulls every Samsara trailer into `trailers/{samsaraId}` (name, tracker model and serial, latitude/longitude, address, speed, `lastReportedAt`), skipping units silent for 100+ days. The **Trailers** tab (`aslog.dev/#trailers`) lists them with moving / parked / quiet 7+ days counts, search, sorting and a map link per unit.

## Duty cycles (automatic)

Every sync classifies each truck's duty cycle from its last 90 days in Samsara (fuel & energy report: annual miles, MPG including idle, idle %) using each manufacturer's rules (`scripts/duty.mjs`):

| Model | Rules |
|---|---|
| Detroit | Severe: under 30k mi/yr or under 5.0 MPG · Short Haul: under 60k mi/yr or under 6.0 MPG · Efficient Long Haul: 7.0+ MPG with under 20% idle · else Long Haul |
| Cummins X15 2020+ | Severe under 5 MPG · Short Haul 5-5.9 · Normal 6-6.9 · Light 7+; idle over 40% drops Light/Normal/Short Haul one level |
| Cummins X15 EPA 2017 | Severe under 5.5 MPG · Normal 5.5-6.5 · Light over 6.5 |
| Freightliner chassis | Schedule I under 60k mi/yr · else Schedule II |

- Trucks with under 500 lifetime engine hours, or no Samsara report, keep the default (normal OTR: Long Haul / Normal / Schedule II).
- The first classification applies right away; after that a truck only switches once the new duty cycle has held for 14 days in a row.
- Results are stored in `dutyCycles/{vehicleId}` (`current`, `state` with any pending change, `metrics`). Changes are written to the service log with an **Auto** badge.
- In the truck popup, each duty model can be overridden ("Always Severe"); overrides live in `dutyCycles/{vehicleId}.override` and the sync never touches them.
- Schedule items hold the default duty cycle's intervals plus `byDuty` overrides for the others. The Schedules popup has a switcher to view any duty cycle.

## Service tracking

Tracking starts from the first sync after schedules are assigned: for every service item a truck doesn't have a record for yet, the sync writes a **baseline** ("treat as done today at the current miles and engine hours"). It never overwrites existing records.

**The service log is the source of truth.** Each visit in `serviceLog` lists the items it counts as done (`services`: record keys). An item's "last done" is the latest visit that covered it (highest miles, then latest date), worked out in the browser by `lastDoneFrom()` in `web/maintenance.js`; with no visit, it's the item's tracking start in `serviceRecords`. Editing or deleting a visit therefore updates every due date that depends on it. (`scripts/migrate-visits.mjs` moved older entries to this model and checks that every due date is unchanged.)

**Record work** (truck popup, or **+ Record work** on the Log tab) is the one form for a visit: tick the shop jobs (**PM** = oil, fuel filters, grease, levels; **Oil change**; **Air filter**; **Air dryer**; defined in `web/services.js`), add any other single service, and/or describe a **repair**. The "This marks done" list shows exactly which of the truck's items the save covers; untick anything that wasn't done. One save writes the service line and the repair line together (`source: 'app'`, `loggedBy`, remembered on the device), with a 10-second Undo. **Record work** on an item opens the same form with that item ticked. On a local truck, a visit with higher miles also updates its miles.

**Samsara miles in Record work.** Each sync also saves every truck's reading for the day in `odometerDaily/{vehicleId}.days` (`{ "YYYY-MM-DD": { miles, hours, at } }`, UTC dates). Record work fills in miles and engine hours from Samsara: today's live reading, or that day's reading when the date is changed. If someone types miles more than 1,000 mi outside Samsara's readings from the day before to the day after, it asks before saving. Each visit records `milesSource` (`samsara` or `typed`). Local trucks have no readings. `scripts/backfill-odometer.mjs` filled in the past 12 months once (one Samsara call per day: `/fleet/vehicles/stats?time=…`):

```bash
SAMSARA_API_KEY=... node scripts/backfill-odometer.mjs --days 365          # dry run
SAMSARA_API_KEY=... node scripts/backfill-odometer.mjs --days 365 --apply
```

For trucks added later (like a second Samsara account's), run **Actions → Backfill odometer** with the account number: first with *apply* off to see the summary, then on to write.

On the site, the **Next service** column shows each truck's most urgent item. Click a truck to see every item with its due point (miles, engine hours or date, whichever comes first) and status: overdue, due soon (within 10% of the interval, at least 2,500 mi, or 30 days) or OK. **Record work** on an item logs a service; miles, hours and date default to the truck's current values and can be edited to back-date a service.

| Collection | Contents |
|---|---|
| `serviceRecords/{vehicleId}` | `items` map keyed `{scheduleId}__{itemId}` → the item's tracking start `{ miles, hours, date, source: 'baseline' }` |
| `serviceLog/{autoId}` | One entry per visit line: truck, date, miles, hours, `services` (record keys), `itemName`, note, `loggedBy`, `type: 'repair'` for repairs, `loggedAt` |

The **Service log** tab (`aslog.dev/#log`) lists every logged service, newest first, filtered by period (last 7/30/90 days, 12 months, all time or a custom date range, on the service date) and by unit. Clicking a unit opens that truck.

The due-date logic lives in `web/maintenance.js` and is covered by `npm test`.

## Receipts and where the parts went

1. **The buyer sends a photo** of each receipt: on WhatsApp (`twilio/README.md`) or with **Upload receipts** in Inventory. A caption or a truck number written next to an item says which truck it's for; neither is needed.
2. **The reader** (`scripts/read-receipts.mjs`, the "Read receipts" Action, Claude Sonnet 5.5) sorts every photo in order: **0** is it legible, **1** is it a registration, **2** is it an inspection (both read as paperwork), **3** it's a receipt: **3.1** is it shared by the shop (the note says shop, shop supplies, inventory or taller with no truck: every item is a shop cost; supplies and tools always are), **3.2** otherwise it's for a specific service (a truck named, or matched to the work later). It turns each line into an item with a kind (`part`, `labor`, `core`, `fee`, `supplies`, `tool`, `credit`, `paperwork`), a stable `id`, and its real `cost`: the price plus its share of the tax and fees (card fee, surcharge, shipping), split by price (`landedCosts` in `web/items.js`). **Nothing is counted on a shelf:** parts (filters, tires and batteries too) are bought for the job and tied to the repair or service that used them; oil and other bulk fluids (coolant, DEF, grease) are shop supplies, split across the fleet. Add-ons go with the part they came with: a core charge and the core return that cancels it, and item fees (state battery or tire fee, disposal), are folded into that part's cost (`addOnLinks`), so they never need matching and land on the same truck. Supplies, bulk fluids and tools are shop costs the day they're bought (tools over $500 are spread over 12 months); parts, labor and cores wait in the pool until they're tied to work (a repair, or a service: PM, oil change, tire or battery change). Totals that don't add up wait for admin (**Parts → Receipts → To review**). The very same photo sent again (byte for byte, `photoHash`, the SHA-256 of the file) isn't read at all: the receipt is marked `duplicate` (`duplicatePhotoOf` the earlier one), counts for nothing, and the sender gets "This picture is a duplicate of one already sent on Nov 10 (Doggett Freightliner $1546.54), so it was ignored." A retake of the same paper is never caught this way, and a photo whose earlier copy couldn't be read is read again. The same invoice sent twice (same store and invoice number) keeps one copy: the newer one replaces the older (`replacedBy` on the older, which then counts for nothing and asks nothing), unless the admin already worked on the older one (edited it, approved it, or confirmed, rejected or made a match on it); then the newer copy is set aside instead (`copyToKeep` in `scripts/receipt-reader.mjs`).
3. **The mechanic records work** as always. Saving work starts the matching run right away (through the Twilio Function `twilio/start-matching.js`, about 12 seconds after saving, once Undo has passed), so parts already bought are tied to it in a minute or two. The work form says what it used (kits for oil and filters, tires, batteries).
4. **The matcher** (`scripts/match-items.mjs`, same Action, right after reading) works in two passes. First the rules, with no AI (`ruleUses` in `web/items.js`): what the work log used comes out of the oldest batch of that part with some left (batches set aside for that truck by the buyer's note first), only from receipts dated by the work's date + 2 days; what no batch covers shows as "no receipt yet" until one comes in. **Tires** are tied by a rule too, not by Claude: tires are usually bought before anyone knows which unit gets them, so the unit number on a tire receipt (or in the buyer's text) is one the buyer gave the store and is ignored (`isTireText` in `web/items.js`; the receipt keeps it as `unitOnReceipt`, shown as "receipt said T-24 (ignored)"). Tires wait unassigned, counted under Parts on hand, and each logged tire change takes, for each position it changed, the oldest unassigned tire bought by that day: steer tires for a truck's first axle, drive tires for its others, trailer tires for trailers, then a tire that doesn't say, then any (`tireUses`). A receipt that also charges for mounting or a road call keeps its unit (the tire went on right there), and a tire admin ties to a unit by hand stays there. Unused tires aren't flagged as parts no work explains, and the buyer's reply says "Tires get tied to a truck when the tire change is logged." Then Claude ties pool items to the repairs and services done on or after the purchase date (`inWindow`): work logged before a part was bought can't have used it. Labor and cash paid to a mechanic are the exception, since they're often paid after the job (up to 30 days after). Guesses under 45% (`MIN_CONFIDENCE`) aren't saved: the item stays open until its work is logged, or the 90-day rule takes it. At 85%+ confidence a tie counts right away, and so does an item bought for a truck when the AI's pick is that truck's only work within a day of the purchase (`onlyWorkThatDay` in `scripts/item-matcher.mjs`); otherwise it waits for admin as one question per receipt in **To review → Is this right?** ("Is this receipt for T-27: Cambio de Radiador?" with **Correct**, **Change** and **See receipt**; Correct confirms every match on that receipt), except for receipts under 3 days old (`NEW_DAYS`): the work they're for is often not done yet, so only sure ties count and unsure guesses wait until the work is logged or the receipt is 3 days old. Claude is also told how its unsure guesses turned out (how many admin confirmed, and recent examples right and wrong: `guessHistory` in `scripts/ai-memory.mjs`), so its confidence matches how often it's right. Every tie is an `itemUses` doc (`by: rule|ai|admin`) that is never re-priced: a use costs its batch's price, so past costs don't move. It first asks Firestore whether anything new happened since its last check (work logged or edited, a receipt read or edited, a match made or changed: a few reads, `changedSince`) and stops if not; otherwise it loads only recent receipts, matches and repairs, and skips the Claude call when the open items and repairs haven't changed. The reader likewise asks only for waiting receipts (`queryDocs` in `scripts/firestore-rest.mjs`), so the half-hourly runs cost a handful of Firestore reads instead of whole collections.
Each receipt in **Parts → Receipts** shows how far it got (`receiptMatch` in `web/items.js`): **Waiting to be read**, **Needs a look** (admin only), **Read · 4 of 5 matched**, or **Read and matched** once every line has a place (shop lines count once read; parts, labor and cores once tied to work, or once admin says the shop used them). Admin can filter the list by these, and a receipt's popup lists the lines not matched yet and why.
5. **Admin → Parts → Receipts** opens on **To review**, what needs a look: purchases **without a receipt** to approve (cash texted as "cash drive axle T-24 $350", or a Cash App/Zelle screenshot; **Approve**, **Edit** or **Reject**, with this month's total per buyer; nothing counts toward a truck until approved), receipts the reader wasn't sure of or couldn't read, matches the AI wasn't sure of, parts bought 2+ weeks ago that no work explains, repairs with no parts, and (folded) the AI's own matches of the last two weeks. **Right** confirms; **Change** picks another repair, a truck with no repair, shop supplies or "still on the shelf". Below: **Spent per truck** (everything its work used, each from a receipt) and **Notes for the AI**. **Setup → Parts & kits** holds the parts list and what each service takes (it makes the buyer's To buy list); nothing in it is counted.
Every receipt shows three dates: when it was **sent** (`createdAt`, and how: WhatsApp, text, the app or typed), the **date on the receipt** (and the time, when printed), and when the **work** its parts went into was done (the repairs its lines are tied to, `receiptWork` in `web/items.js`; unsure matches say "maybe").

6. **Corrections teach the AI.** Every change admin makes, to what the reader read (receipt form) or to a match, is saved in `corrections`. Both prompts include admin's notes (`meta/aiMemory`) and the 30 most recent corrections of their kind (`scripts/ai-memory.mjs`). **To review** shows how often the AI was right this month. The buyer (Inventory) only sees **Receipts** and **To buy**.

| Collection | Contents |
|---|---|
| `receipts/{id}` | `status` (`waiting`, `read`, `review`, `unreadable`, `error`), `vendor`, `date` and `time` (printed on the receipt; `time` is HH:MM or null), `createdAt` (when it was sent or uploaded), `source` (`whatsapp`, `sms`; none for the app), `invoiceNumber`, `lines[]` (`id`, `kind`, `text`, `partNumber`, `qty`, `price`, `cost`, `part`, `to`, `vehicleId`, `for`, `flags`), `fees[]`, `feesTotal`, `tax`, `total`, `note`, `uploadedBy` |
| `receiptPhotos/{id}` | The photo (`data`, a data URL) |
| `itemUses/{id}` | `receiptId`, `lineId`, `qty`, `logId` (the repair), `vehicleId`, `by` (`ai`/`admin`), `status` (`auto`, `doubt`, `confirmed`, `rejected`, `snooze`), `confidence`, `reason` |
| `corrections/{id}` | `type` (`reading`/`match`), what the AI said and what admin changed it to |
| `meta/aiMemory` | `notes`: what admin tells the AI |

## Pages

Each person has their own address. It's the same app (`web/index.html`); the deploy (`deploy-pages.yml`) copies it to each path and `app.js` picks the view from the path:

| Address | Who | Password |
|---|---|---|
| `aslog.dev` | Mechanic (EN/ES): the work list first, then every other truck folded ("All other trucks", "Out of service"), with a search box (truck number or end of VIN) | none |
| `aslog.dev/receipts` or `aslog.dev/parts` | Inventory: receipts, to buy (EN/ES), and **Analytics ↗** (opens the Analytics page) | `antonio` (or admin's) |
| `aslog.dev/admin` | Admin tabs: **Overview** (home), **Fleet** (trucks, trailers, inspections), **Parts** (receipts, with what to review), **Records** (service log), **Setup** (settings, schedules, parts & kits), and **Analytics ↗**, which opens the Analytics page; links to the other pages in the header | `Covington` or `antonio` |
| `aslog.dev/analytics` | Analytics, in a softer look: the office's page, and admin's and the buyer's too (`/admin#analytics` forwards here) | `andrea`, `antonio` or admin's |

Old links (`aslog.dev/#inventory`, `aslog.dev/#trucks`) forward to the new addresses. The passwords only keep each person on their own page: anyone can read them in the code.

## Overview (admin's home)

**Admin → Overview** follows what the admin checks, in order: **To do today** (the mechanics' own list: in the yard and needs service, plus paperwork that has expired), **Coming up** (needs service but not in the yard yet, paperwork expiring in 30 days) and **Done today** (the work log). Each truck or trailer shows once: paperwork due on a unit that also needs shop work goes on its work card (tap the line to open the paperwork), and expired paperwork moves that card up to To do today. The tiles at the top count each section and jump to it; the Overview tab's badge counts what's to do today. Receipts live in **Parts**, whose tab badge counts what's waiting in To review (purchases to approve, receipts to check, unsure matches, parts no work explains, repairs with no parts).

## Inspections & registrations (admin)

**Admin → Inspections** lists every truck and trailer with when its annual inspection (49 CFR 396.17, every unit in service) and its registration expire: **Needs action** (expired or within 30 days), **Coming up** (90 days), **No dates on file**, **Up to date** and **Out of service or sold** (nothing to renew). Filter by trucks or trailers and by state; tap a unit to update its dates, plate, state, status or note ("Inspected today" fills in the end of the same month next year). Multi-year plates (Maine trailers) only need the inspection. Each unit is a `compliance/{unitId}` doc (`web/compliance.js`), kept apart from the Samsara data. Expired units also show in the Overview's **To do today**, on the truck or trailer page, and on the mechanic's trailer cards; sold or out-of-service units are left out of the mechanic's lists; the maintenance record PDF shows the plate, registration and inspection dates. Trailers with no GPS tracker can be added by hand (**+ Add a trailer**, `local: true`; the sync leaves them alone). **Renewals by text:** a photo of the new registration or inspection texted to the receipts number (best with the unit and the word, like "54231 registration" or "T-24 inspection"; a paper sent with no text is recognized too, and the unit number written on it, its VIN or its plate tells which unit) is read like a receipt (`scripts/paperwork-reader.mjs`): the unit's dates (and plate) update, the fee counts toward that unit's cost, the popup keeps a **History** with the paper, and the sender gets "Read registration for 54231: good to Dec 31, 2027, plate CU2673 (OK), $85.50. Updated in aslog." A paper whose unit or date isn't clear waits in Parts → To review and changes nothing. A unit can also be **Exempt** (status `exempt`: Mexican plates, no US inspection or registration): its own group in Inspections, never due, and unlike out of service it stays on the mechanics' lists. **Renew together** (admin, Inspections) records several units registered or inspected in one transaction: pick the units (grouped by the date they expire now, with Select all), the new expiration (a year later is one tap), the date paid and the total (split evenly to the cent, or per unit), the agency, and the paper (a photo, or a paper already texted in, which leaves To review; one the reader applied to a unit outside the group puts that unit back). It saves one receipt with a line per unit, so each share counts as that unit's cost under Inspection & registrations, and each unit gets its new date and a history entry ("with 16 others · $175.13 of $2,977.20"). Undo puts everything back (`groupRenewal` in `web/compliance.js`).

The office's trailer sheet was imported once with `scripts/import-compliance.mjs <rows.json>` (the sheet's JSON stays out of the repo: it has VINs and plates). Impossible dates on the sheet ("2/29/2027", "9/31/2027") were moved to the end of the month and are marked **Check** until someone confirms them.

## Analytics (admin)

**Admin → Analytics** shows one truck or trailer for a **Month** (week by week), a **Year** (month by month), a **Range** of dates (week by week up to about two months, month by month after that) or **All** (month by month since its first record): what it cost (every use of a batch tied to its work, each with the receipt it came from; `costEvents` in `web/items.js`), miles driven from Samsara's daily odometer (`odometerDaily`; trailers have none), cost per mile, and the work logged. A chart shows spending per period; **Receipts behind $X** lists the receipts its costs came from, plus anything used with no receipt yet; tap a period to see the work and each cost in it. Every cost has a receipt button that opens the photo (one Firestore read, only when tapped). Shop shared expenses (shop supplies and tools) always count in the fleet's totals, and by default in each truck's as an even share (shop costs ÷ the number of trucks, `shopShare`; trailers get none); on a truck, **Exclude share of shop shared expenses** leaves its share out. **Whole fleet**, all time, opens first and is a dashboard: tiles for what was spent, miles (every truck with readings; one `odometerDaily` read per truck, once per visit), cost per mile, work, and the **unmatched receipt items** (bought in the dates, not tied to any work yet); **Spent by truck**, a donut with the shop shared costs, the six biggest trucks and the rest folded into "others" (tap a truck to see it alone); **Where it went** (maintenance: the cost of work logs that reset a maintenance schedule item, i.e. its miles reminder; repairs: every other job; shop supplies and tools; inspection & registrations; parts on hand: the unmatched receipt items. Shares are of that panel's total, since parts on hand aren't in what was spent); a **Monthly trend** (the chosen months, or the 12 months up to a chosen month or short range, shop shared costs stacked on top); every truck and trailer by what it cost; and the unmatched items with their receipts. Cost per mile counts only the miles since receipts started being read, so months before that don't make it look like nothing. One truck shows the same tiles, trend and breakdown for itself. The math is in `trendMonths`, `spendByKind`, `pieSlices` and `unmatchedItems` (`web/analytics.js`). **Tires** shows every tire bought in the dates (by the receipt's date), fleet-wide: what was spent (fees and tax included), tires bought and the average price, how many were installed and on which units, and how many are on hand; **Spent on tires by truck** (each unit opens to its tire changes: date, positions, the receipt they came from, cost); **Tire receipts**, each with a bar showing where its tires went (and "receipt said T-99 (ignored)" or "unit kept" for a road call) and its photo; and **Every tire**, one table filterable by unit or on hand (`tireReport` in `web/analytics.js`; tire changes record each tire's position, `positions` on the tire's itemUses). **aslog.dev/analytics** is the same Analytics on its own page for the office, in a softer look (light borders, rounded corners, sentence case) and with no other tabs. It takes the admin password or its own office password (`andrea`), which opens that page only. Like the other passwords, these are only there to keep each person on their own pages: anyone can read them in the code. The math is in `web/analytics.js` (`periodsFor`, `milesIn`, `unitBreakdown`, `fleetBreakdown`) and covered by `npm test`.

## Paper work log import

`scripts/seed-work-log.mjs` loads a typed-up paper work log (JSON; format at the top of `scripts/work-log.mjs`). **Keep the file out of this repo**: it's fleet data, and `.gitignore` blocks `work-log*.json` and backups.

```bash
node scripts/seed-work-log.mjs path/to/work-log.json           # dry run: every change, before → after, nothing written
node scripts/seed-work-log.mjs path/to/work-log.json --apply   # saves a backup next to the file, then writes
node scripts/seed-work-log.mjs --undo path/to/work-log.backup-….json
```

- Every line becomes a `serviceLog` entry (`source: 'worklog'`, fixed ids `worklog-NNN-<unit>`, so re-runs don't duplicate). Repairs get `type: 'repair'` and show with a **Repair** label in the Log tab and PDFs. Lines with no date show "Not written".
- Each entry's `services` say what it counts as done: `oil`, `fuelFilters`, `chassisPm` (M1 / A / 15k), `airFilter`, `airDryer`, matched to the items the truck's schedules have. The latest one (highest miles) becomes the item's record, replacing the launch-day tracking start. A newer **Record work** on an item from the app is kept.
- `localTrucks` are added to `vehicles` as `local-<name>` with `local: true`: trucks that aren't in Samsara. Their miles come from their latest logged service and the sync never touches them.
- `outOfService` writes `vehicleStatus/{vehicleId}` (see below).

## Out of service

**The pickers** (Change on a match, Pick repair, Pick parts) have a search box (truck number, repair or part text) and also offer what the AI never picks: work in the 30 days *before* a part was bought (**Earlier work, before it was bought**), and parts bought in the 30 days *after* a repair (**Parts bought after this work**), for a part taken from the shelf and bought later to replace it.

**After 90 days** (`AGE_DAYS`, `agedUses` in `web/items.js`, run by the matcher at least once a day): a receipt item still not tied to any work becomes a cost anyway. An unassigned part becomes shop supplies; one the receipt or note said was for a truck becomes that truck's cost ("not matched in 90 days"). Tires keep waiting for their tire change, and items admin marked still on the shelf wait until that runs out. Admin can move any of them with Change, like a match.

**A part that failed** (a second part was bought because the first broke): in the part picker (Change, or **This part failed** on a Bought, no work found card) the admin picks what happened, saved as `failed` on the part's itemUses: **Returned for credit** goes to shop supplies, where the store's credit line cancels it out (if no credit from that store of about that amount comes in 30 days, it's back in To review as **Returned, no credit yet**: *Credit came*, or *No credit: shop loss*); **Defective, not returned** is tied to the repair it failed on (that truck's cost, labeled "failed part"); **Broke during install** is a shop cost under **Shop losses** (its own category in Analytics → Where it went).

**Repairs for next visit**: on a truck's or trailer's page, anyone (admin or mechanic) types a repair to do when it's back (`repairTodos/{id}`: text, who, when, `unitType`, `status` open/done/removed). An open one counts like overdue maintenance: the unit "needs service", its card says "To do: …", and when Samsara shows it in the yard it's on the mechanics' **In the yard and needs work** list (trucks and trailers) and admin's **To do today**. Units with no GPS tracker show it until it's done. In **Record work** (truck or trailer), the open to-dos are checkboxes: ticking one turns on Repair and writes it in, and saving closes it tied to that work entry (`logId`). **Done** or **Remove** closes one directly; each has Undo.

**Truck popup → Mark out of service** saves `vehicleStatus/{vehicleId}` (`outOfService`, `reason`, `since`). The truck shows **Out of service**, isn't counted as overdue or due soon, and the sync keeps it listed even after Samsara has been silent for 100+ days. **Back in service** in the popup undoes it.


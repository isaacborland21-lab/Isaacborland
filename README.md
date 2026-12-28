# Project Hub

Next.js + Clerk (auth) + Supabase (Postgres, for data later). Invite-only —
the homepage itself is the sign-in screen; everything else sits behind it.

## Setup

1. Copy `.env.local.example` to `.env.local` and fill in your Clerk and
   Supabase keys.
2. In your Clerk dashboard: turn OFF public sign-up (Restrictions), then
   invite yourself and anyone else under Users → Invite.
3. `npm install && npm run dev` to test locally.
4. Push to this repo — Vercel is connected and deploys automatically on
   push to `main`.
5. In Vercel: Settings → Domains → add isaacborland.com, then match the
   DNS records it gives you in GoDaddy's DNS management.

## Notes

- The dashboard's project list is currently hardcoded placeholder data —
  swap it for a Supabase query once there's real data to show.
- The homepage IS the login screen (`app/[[...sign-in]]/page.tsx`). There
  is no separate marketing page in front of it.

## Work orders / Lawn care / Other jobs tabs

Three more field trackers that work like the graffiti one: the crew log a job on their phone,
take a **before** photo (starts the timer) and an **after** photo (stops it). Each tab keeps its
own list, so work orders, lawn care and other jobs never mix. Graffiti is unchanged.

**One-time setup:** run `supabase/jobs.sql` in the Supabase SQL editor (creates the `jobs` table; photos go in
the existing private `graffiti` bucket). Then Admin tab → tick **work orders**, **lawn care** and/or
**other jobs** for each person. **The graffiti switch gives graffiti and nothing else.** Work orders, lawn care and
other jobs each need their own switch, so a graffiti crew account never sees them. On the `/crew` page a person
gets one big button per tracker they have (Graffiti, Work order, Lawn care, Other job; the buttons only show when
they have more than one), the first is the default, and the phone remembers the last one picked. Crew never see
prices unless you give them that job tab *and* the invoice switch. Graffiti-only crew accounts land on `/crew`
from the main site; an account that has a job tab is not sent there.

- A job has a **title**, optional **work order #**, a **city** (Helena or Bozeman, required), an address
  (typed, or **Use GPS** to fill it in and pick the city), notes, and before/after photos.
- Three ways to log: **Take before photo** (saves + starts the clock), **Log it without starting**, or
  **Already finished** (type the minutes and add both photos). Title and city are required before any photo.
- **Billing** is per job: *Hourly*, *Flat price* or *Hours + materials* (a list of materials with amounts).
  Only the owner, or a crew account with the **invoice (prices)** switch on that tab, can see or change
  prices; everyone else never receives them from the server and logs everything as hourly.
- **Invoices** (Owner, or crew with the tab's **invoice (prices)** switch): each tab has an **Invoice →** link to
  `/jobs/<tab>/invoice`. It works like the graffiti invoice: a month per city, finished jobs by the day they were
  finished, a tick box per job, **Mark as invoiced** freezes the total, rate and job list, and the owner can
  undo it. Hourly jobs bill with the tab's rate, minimum and rounding; flat jobs bill their price; hours +
  materials adds the materials list. Each tab (work orders, lawn care, other jobs) has its **own rate and
  Bill to / PO numbers** under *Billing settings* (owner only). Business name, address, terms and time zone
  are shared with the graffiti invoice. Download CSV or print/save as PDF with before/after photos. A job on a
  sent invoice can't be deleted or have its city, status, time or price changed until the invoice is undone.
  Google Sheets (.xlsx) output for jobs is not built yet.
- **Date ranges:** both invoice pages (graffiti and jobs) have a **Month | Date range** switch. Pick any start and end day
  (both included, up to a year) to invoice work finished in between, e.g. Oct 15 - Nov 5. Month invoicing works as before.
  A range invoice keeps its own dates, so it can be viewed, downloaded and undone like any other, and its jobs are
  never offered again on a month view. Run the two `alter table ... add column date_from / date_to` lines at the end of
  `supabase/graffiti.sql` and `supabase/jobs.sql` once (safe to re-run).
- **One more SQL step for invoices:** re-run `supabase/jobs.sql` (it only adds the `job_invoices` table).
- Existing installs: nothing to re-run for graffiti; just add `supabase/jobs.sql`.

## Trends (graffiti)

**Graffiti → Trends →** (owner, or a Manager: graffiti tab + invoice switch). How many tags the crews are finding, where, and
what kind, for any time period, city or tag type: plain-English "what stands out" findings, tags per day/week/month, top
streets and busiest ~300 m blocks, a map (every tag, or hot blocks), tag types and surfaces, spots that were cleaned and
tagged again, tags still open, and who handled them. The math is `lib/graffitiTrends.ts` (pure, no database); the data
comes from `GET /api/graffiti/trends`. Counts are when a crew **found and logged** a tag, not when the graffiti went up,
and every finding has a minimum sample size so a few tags can't fake a pattern. A long stretch with no tags at all
(14+ days) gets a warning, because it usually means invoices that were never imported.

### Importing old invoices (owner only)

**Trends → Import old invoices →** (`/graffiti/trends/import`). Brings tags from invoices made before the tracker into
Trends, so it can look back further. Choose the city, pick one or many files, look the rows over, optionally find map
positions, then import.

- **What it reads:** an invoice `.xlsx` with an **Instance Reporting** sheet (a header row with Date, Street Intersection,
  Surface, Graffiti type, Time arrived / left, Chemical, Notes; headers are matched loosely), or a `.csv` with at least Date
  and Street Intersection. The invoice's money lines have no per-tag date, so an invoice without the tag list can't be
  imported. PDFs and old `.xls` can't be read. Tag types are matched by words (slap/sticker, chalk/sharpie/marker/pen,
  spray/paint, flyer/poster; anything else is "Other" and keeps its words). Minutes on the job come from arrival/left; invoices
  often drop AM/PM, so a negative gap is read as crossing 12 o'clock and anything over 10 hours is left blank.
- **Where it goes:** the separate `graffiti_history` table (migration at the bottom of `supabase/graffiti.sql`), used **only**
  by Trends. It never touches the live tracker, invoices, patrol or coverage. Each import is one batch with an **Undo this
  import** button. Re-importing the same file is harmless (a per-row duplicate key). Rows on days the live tracker already
  has tags for that city are left unticked by default so the same tag isn't counted twice.
- **Map positions (optional):** the browser asks OpenStreetMap (Overpass) for the point where the two streets of an
  intersection meet, about one question a second, and shows a link to check each. If the streets cross in more than one place
  the row is left without a position rather than guessed; a typo can be fixed in the Place box first. Found positions are
  reused for the same intersection in later imports. Without a position a tag still counts everywhere except the map and the
  busiest blocks.
- **How Trends treats imported tags:** counted in every total, chart, type, surface, chemical and street breakdown. A street
  written without a suffix ("Main") is counted with the tracker's street when only one street has that name ("Main Street").
  Imported tags are never used for the "tagged again" repeat spots (an intersection is too rough). Their crew shows as
  "Old invoices (crew not recorded)".
- **If the table isn't set up yet,** Trends keeps working with the live tags; only the import page reports an error.

## Patrolling and coverage (graffiti)

> **Paused for now.** The "Start patrolling" bar, the drive routes on the crew map and the Coverage link are hidden, and
> the server refuses new patrol points. Nothing was deleted: the code, the API and the saved tracks are all still here.
> To bring it back, set the environment variable `NEXT_PUBLIC_PATROL=on` in Vercel (Settings → Environment Variables)
> and redeploy. Everything below describes it when it is on.

Crews who drive around looking for graffiti tap **Start patrolling** at the top of the graffiti tracker (crew page or main
site). While it's on, the phone records a point about every 80 m driven and keeps the screen awake (screen wake lock), so
the browser keeps getting GPS; nothing is recorded while it's off. Points queue on the phone and upload every 30 seconds,
so dead zones lose nothing; if the page is closed mid-patrol it offers **Resume**. It stops itself after 10 hours.
Limits of a web page: recording pauses if the phone locks or the crew switch apps (phones without wake lock support
need Auto-Lock set to Never), and it uses battery, so keep the phone on a charger.

- **Crew map:** a time filter (Today / 7 / 30 days), **Color: who did it**, a hover/tap label with who and when, and
  today's patrol routes drawn per crew so crews can see where others have already been.
- **Coverage** (owner only, Graffiti → Coverage →): Bozeman/Helena split into ~300 m blocks, each colored by days since a
  crew drove through it while patrolling or logged a tag there (grey = never). **Check next** lists blocks that get
  tagged but haven't been covered lately (tags in the last year x days since covered). Pick a day to see routes driven.
- Data: `supabase/patrol.sql` (`patrol_points` raw tracks, deleted after 90 days; `coverage_cells` last visit per block).
  Tell crews what's recorded and when before turning it on.

## Live client map (graffiti)

Graffiti → Invoice → **Live client map links** (owner only). Create a private link for Bozeman or Helena and send it to
the client. It opens a read-only map at `/share/map/<link>` with no sign-in: finished tags only, pins colored by month,
a button per calendar season (newest season shown first, "Show all" for everything). It refreshes itself every minute,
so new tags appear on their own. Clients see the spot, address, date and tag type; never crew names, notes, photos,
times or prices. Anyone with the link can view it, so share it only with the client; **Turn off** kills a link at once.
Links are stored in `graffiti_settings` as `share:<token>` (no extra table). The map uses free OpenStreetMap tiles.

## Google My Maps export (graffiti)

Graffiti → Invoice → **Google My Maps export**. Pick Bozeman or Helena and a layer (a calendar season:
Spring Mar-May, Summer Jun-Aug, Fall Sep-Nov, Winter Dec-Feb, or a whole year), then **Download for My Maps (.csv)**.
In My Maps: Add layer → Import the file → Latitude/Longitude as the location, Name as the title → Uniform style →
Group places by: **Month** (one color per month). To refresh the current season later, use the layer's menu →
Reimport and merge → Replace all items with the new file; the shared link doesn't change. Limits: 10 layers per map,
2,000 pins per layer. Bozeman uses one layer per season; Helena is its own map with one layer per year.
My Maps has no API, so this is a manual import.

## Graffiti tab (removal tracker + monthly invoice)

Crew log each tag on their phones. Location is auto-filled from GPS, the timer
starts when the **before** photo is taken and stops when the **after** photo is
taken. The owner prints a monthly invoice for the city from `/graffiti/invoice`.

**One-time setup (the tab will not work until this is done):**

1. Run `supabase/graffiti.sql` in the Supabase SQL editor. It creates the
   `graffiti_incidents`, `graffiti_settings` and `graffiti_invoices` tables
   (RLS on, no policies, so only the server's service-role key can read them)
   and a private `graffiti` photo bucket.
2. Sign in as the owner → **Admin** tab → give each crew member the
   **graffiti** tab. Anyone without it never sees the tab and gets 403s.
3. Open **Graffiti → Invoice** → Billing settings and set the **hourly rate**
   (default is $0 and marking a month invoiced is blocked until it is set),
   business name, bill-to address, PO number and time zone.

**Reporting and using it on several phones**

- Anyone with the graffiti tab can **report** a tag (Log new → *Report it*): photos
  of the tag and their name is recorded. (There is no Urgent flag any more: it was removed from
  reporting, and the server ignores it. An old urgent tag can still be cleared.) Whoever
  removes it opens it from the list, taps **I'll take this** (so two people do
  not both drive out), then uses the normal before/after photos.
- Everyone's list refreshes every 15 seconds and shows a toast for new reports.
  The **Reported** filter lists open reports. There are no push, text or email
  alerts, only what shows in the app.
- Someone else can take over a claimed job; only the person who took it (or the
  owner) can give it back.
- Existing installs: re-run `supabase/graffiti.sql`. It adds the new columns and is safe to re-run.

**More photos on a tag**

- A tag still has its three timer photos (as reported / before / after). On top of those, any
  graffiti crew account can add **more photos to any tag at any time**: open the tag → *More photos* →
  **Take photo** (camera) or **Choose photos** (pick several from the phone). It works in every
  status, including a finished tag and one on a sent invoice, because extra photos never change the
  time, the status or the bill.
- When *reporting*, you can attach several photos at once (the first is the "as reported" photo, the
  rest are saved as extra photos right after the report; up to 10 at report time).
- Photos upload one at a time, each shrunk like the others. If the signal drops part-way, what was
  already added is kept and the message says how many to choose again. Up to 30 extra photos per tag.
- Each photo shows who added it and when. Any graffiti crew account can remove a photo.
  Deleting a tag removes all its photos. The list card shows "+N photos".
- Extra photos are **not** printed on the invoice's photo page (only the before/after photos are).
- **Logging a tag that is already finished** (Log new → *Already finished? Log it without the timer*):
  the **minutes it took** (at least 1), a **before photo** and an **after photo** are all required (the
  app and the server both refuse it otherwise), because there is no timer to vouch for the job. Photos
  can be chosen from the phone's photos or taken on the spot. They are only attached to the tag; the
  time on site is the minutes you type (a picked photo's time can't be trusted, so it never sets the time).
- **Removing a tag**: *Take before photo* / *Take after photo* open the camera, and an **Or choose a
  photo from your phone** button sits under each (also *Replace after photo* on a finished tag). Either
  way the timer uses the moment the photo is **handed to the site**, not when it was originally taken, so
  a picked photo starts or stops the clock *now* (the time never goes backwards).
- Setup: re-run `supabase/graffiti.sql` (adds the `graffiti_photos` table). Until it is run the tag
  list still works; only the extra photos are missing and adding one reports an error.

**Google Sheets invoice (one list of every tag removed)**

- Each finished tag is credited to whoever took the job (else whoever finished it,
  else whoever reported/logged it), using the name on their login. The on-screen
  invoice and the CSV still group by that person. The **Google Sheets download does
  not**: its Invoice Sheet is one list of every tag removed (oldest first, no person
  headings or subtotals, one total), and the Instance Reporting tab keeps a *Done by* column.
- The crew record the **type of tag** (Slap tag, Chalk pen/sharpie, Spray paint, Outdated/tattered flyer(s), Other), **what it is on** and the
  **chemical used** (boxes: SSR, Bare brick, Razor, Other; paint-over jobs use *Other* and type it in). Choosing *Other* on the tag type, what it's on or the chemical opens a box to type it in. They are in the CSV, and the tag type fills the sheet's *Graffiti type* column
  (so the line reads "Graffiti Removal at Main St, Slap tag on Electrical box").
- Invoice page → *Google Sheets invoice*: upload your own invoice sheet **once**
  (Google Sheets → File → Download → Microsoft Excel .xlsx). It is kept in the
  private `graffiti` bucket, not in this repo (it has your logo and letterhead).
  After that, *Download for Google Sheets* builds the month in that exact layout;
  open it in Drive with Google Sheets. Re-upload only if you change the layout.
- The sheet always bills in half-hour steps with a half-hour minimum (that is what
  the template's formulas do). To make the on-screen invoice match, set
  *Round time up to nearest* to 30 min in Billing settings.
- The list is written into the file when you download it. If you edit jobs in the
  tracker afterwards, download again.
- Existing installs: re-run `supabase/graffiti.sql` (adds the new columns and lets
  the bucket accept .xlsx).
- **Chemical bill-back**: when a job used a high amount of chemicals, the crew turns on **Chemical Bill
  Back** (off by default; under *Chemical used* when removing a tag, or on the tag itself afterwards). It
  asks **SSR or Bare Brick**, then the **gallons** (default 1). The **price per gallon** for each is set by
  the owner in Billing settings (crew never see prices). The invoice bills it as its **own line item** under
  the tag (on the page, in the CSV and in the Google Sheets file), separate from the hourly work, and the
  total due is both. It does not change the minutes billed. A tag with a bill-back whose price is still $0
  can't be marked invoiced (the page says which). A sent invoice keeps the prices it was sent with, like the
  rate. Existing installs: re-run `supabase/graffiti.sql` (adds the columns).
- **Letting crew use the invoice**: Admin tab → tick **graffiti invoice** for that person
  (they also need the graffiti tab). They then get an *Invoice* link in the tracker and can
  view the invoice, print/download it (PDF, CSV, Google Sheets) and mark a month invoiced.
  Billing settings, the template upload and "undo invoiced" stay owner-only.
- **Required before a photo**: what it's on and the chemical used must be filled in before the
  before photo (or the after photo / starting or finishing without a photo). The tag type always
  has a value. A report only needs what it's on, since nothing has been removed yet.
  The server enforces this too, not just the form.

**How billing works**

- Each tag bills at least the configured minimum (default 30 min). The actual
  time is always stored and shown next to the billed time, and is in the CSV.
- A tag belongs to the month (in the configured time zone) it was finished in.
- Invoices are per city. A tag is **Bozeman** or **Helena** by where its pin is
  (the closer city centre); on the invoice page the owner or a crew account with the
  invoice switch can move any one tag to the other city (or back to automatic).
- Each city is billed to its own department: *Billing settings* has a Bill to address and PO number for Bozeman and one for Helena (rate, minimum and terms are shared). They go on the printed invoice and the Google Sheets file.
- Each tag still to invoice has a tick box (all ticked to start). Downloads, totals
  and "Mark … as invoiced" use only the ticked tags; unticked tags stay uninvoiced
  and are offered again next time. A city can have several invoices in a month
  (INV-202610-HEL, INV-202610-HEL-2, …); a tag can be on only one.
- "Mark as invoiced" freezes that invoice's rate, minimum and tag list. Later
  setting changes never alter it. If a tag on it is edited afterwards the page flags
  it as changed, and earlier months with tags still to invoice are flagged.
- Only the owner can change settings or undo an invoice. A tag on a sent invoice
  cannot be deleted or moved to the other city.
- **Deleting a tag**: any account with the graffiti tracker can delete any tag (not only the person who
  logged it). Tags on a sent invoice are the exception: undo that invoice first.
- **Dating a report**: *Report it* has a **Date it was found** box and *Already finished* has a **Date it was
  done** box. They default to today and can be set back up to a year (never forward). A tag dated a few days
  back is stamped at noon that day (site time zone), so it lands in the right invoice month. The timer job
  (*Take before photo*) is always "now".
- **Location and date from a photo**: when a chosen photo still carries its EXIF data (read in the browser
  before the photo is shrunk), the pin moves to where it was taken and the date box to the day it was taken.
  A pin moved by hand, or a date typed by hand, is never overridden. Phones and browsers often remove the
  location from a photo when it is chosen from the library (it depends on the phone and its picker settings),
  so when it is missing the pin simply stays where it was and a message says so. The saved
  photo itself carries no location (it is re-drawn to shrink it).

**Notes**

- Photos are shrunk in the browser to about 100 KB each (JPEG, 1600px when the
  scene is simple, down to 720px on the long side for a busy wall; GPS/EXIF
  removed) so the graffiti and job photos, which share one bucket, stay inside
  Supabase's free 1 GB, and because Vercel limits request bodies to about 4.5 MB. They are served only through
  `/api/graffiti/photo/...` after a sign-in + tab-permission check. Anyone with
  the graffiti tab can view every photo.
- There is no offline queue. If a save fails the photo and its start time stay
  on screen so the crew can retry when they have signal.
- Maps use Leaflet from unpkg and OpenStreetMap tiles; intersection lookup uses
  the free Overpass and Nominatim services (no API keys).

## Snow removal

A **Snow removal** button on the `/crew` page (and a *Snow removal* tab on the main site for you). It isn't a log; it shows the crew:

- **Where you are:** a live map with the phone's position (blue dot and accuracy ring) and a red label for each pinned route.
  Tap a label to open that route. **Center on me** jumps back to the phone.
- **The snow route:** the route's PDF (Google Maps screenshots with the roads and sidewalks we plow drawn in red), one page
  at a time, with **+ / −** zoom, **Full screen** for reading in the truck, and **Open PDF** for the phone's own viewer.
- **Closest route:** routes are listed by name with their distance from the phone. On a phone's first visit the closest
  pinned route opens by itself; after that the phone remembers the last route picked and offers *Closest to you: … Open it*
  when a different route is nearer.
- **Weak or no signal:** every route that's been opened stays saved on the phone, and **Save all routes for no-signal use**
  saves the rest. While the crew page is open, saved routes still open with no signal. (The site itself has no offline mode, so
  a phone with zero signal can't load the page from scratch. Open it before heading out.)

**Stops (route PDFs with one page per property):** when you pick a PDF, the site reads the big heading at the top of
each page and turns the route into a list of stops ("Tinworks Art", "Story Mill Community Center Lot", "1515 S Black Ave"…);
the route's name is filled from the PDF's title. This works with PDFs exported from Google Docs or Word (pages of text +
pictures). A PDF that's only scanned pictures has no text to read, so it shows as one route with no stops.
- After adding, the route opens for editing: **Find N stops on the map** looks each stop up on OpenStreetMap (one a second;
  addresses like "4527 Graf St" are found best, business names sometimes, "Overview" pages never). **Check every pin it
  places**, then fix any with **Tap the map** or **Here** and press **Save**.
- Crew see the stops as a list under the route (tap one to go to its page) and as labels on the map. When a phone with good
  GPS (±400 ft or better) gets within about 500 ft of a pinned stop, the crew page says *You're at Tinworks Art* and opens that
  page by itself, once per arrival.
- **Replace PDF** reads the new pages and keeps the pins of stops whose headings didn't change.
- The route shows **one page (one location) at a time**: ‹ Prev / Next › (or swipe left/right when not zoomed in) to move
  through it, with the stop's name on top. The full stop list is folded under *All stops*. The phone remembers the page each
  route was left on. Only that one page is drawn, so long aerial-photo PDFs stay well inside a phone's memory.

**Who sees it:** you, and anyone you tick **snow removal** for in the Admin tab. It's its own switch, not part of the role
dropdown, so picking a role never turns it on or off. Snow-only crew land on `/crew` like graffiti-only accounts. Only you can add
or change routes.

**Adding routes (you only):** open the tab, then **Manage routes** at the bottom → name, the PDF, optional notes for the crew, and an
optional map pin (**Tap the map** where the route is, or **Use my location**). Without a pin a route still shows in the list, just
not on the map or as "closest". Each route can be edited (name, notes, pin), have its PDF replaced, or be deleted.

**Setup:** nothing to run. The PDFs go in a new private storage bucket, `snow`, that the site creates itself the first time you
upload a route. The route list is a small file in the same bucket, so there's no new database table. PDFs upload straight from
your browser to storage, so large ones are fine (45 MB max per PDF; Supabase's free plan caps files at 50 MB).

## Delinquent sidewalks

Replaces the crew's Google Form, "Delinquent Sidewalk Snow Removal Property Completion Form". A **Sidewalks** button on
`/crew` (and a *Sidewalks* tab under Work on the main site). It asks for the same things as the form (address, date of
removal, time arrived, time left, area cleared, whether the owner asked the crew to leave, notes) plus before and after photos.

**On a phone (the normal way):**

1. **Use GPS** fills in the address (house number + street from OpenStreetMap; check the number, GPS can be a few doors off).
2. **Take before photo – Arrived** saves it with today's date, the arrival time (when the photo was taken) and the photo.
3. When finished: **length × width** in feet for each piece of sidewalk (**+ Add section** for a corner lot's side walk,
   a driveway apron, etc.; the total square feet adds itself up), answer **asked to leave? Yes / No**, add notes, then
   **Take after photo – Done** (saves the time left). The after-photo button stays locked until the measurements and the yes/no are in.

**Already finished?** *Type it in like the old form*: date, times, measurements, yes/no, notes, and both photos from the
phone. A time left earlier than the time arrived is read as crossing midnight.

- Both photos are required (server-checked). Photos live in the private `graffiti` bucket; the tab shows them through
  `/api/sidewalks/photo/<name>`. The edit sheet can replace either photo.
- Measurements are stored as `sections` (JSON list of `{l, w}` in feet); `sqft` is their rounded total, so the report,
  CSV and totals work as before. Properties saved before measurements existed keep their single square-feet number.
- **Repeat check:** typing an address that was already logged this half-month shows a warning with who did it and when.
- **Fixing mistakes:** List → tap a property → change any field or photo. *Tapped Done by mistake?* puts it back to On
  site. Anyone on the tab can edit; only whoever logged it (or Isaac) can delete (its photos go with it).
- **Report** (owner, or the sidewalks switch **and** the invoice switch): one half-month at a time (1st–15th, 16th–end),
  totals, a table, **Download CSV** (the form's columns, plus measurements at the end) and **Print / PDF**.
- **Google My Maps:** Report → *Google My Maps* → **Download for My Maps (.kml)** for the whole season (July–June) or
  one half-month. Each finished property is a pin (red if asked to leave) with its details and the before / after photos.
  First time: My Maps → Add layer → Import. After that: the layer's ⋮ → Reimport and merge → Replace all items (the
  map's shared link stays the same). **My Maps has no API, so it can't update itself**; re-import whenever you want it current.
  Properties with no map location are left out and listed (fix their address in the List).
  Photos in the file are public links `/api/sidewalks/mymaps/photo/<sig>/<name>` that My Maps can open without signing in.
  Each is signed with an HMAC of `SIDEWALK_PHOTO_LINK_SECRET` (falls back to `SUPABASE_SERVICE_ROLE_KEY`), only sidewalk
  photos are ever signed, and changing that secret turns every link off.
- Times use the time zone in the graffiti Billing settings (America/Denver by default).

**Who sees it:** you, and anyone you tick **delinquent sidewalks** for in the Admin tab. It's its own switch like snow
removal; the role dropdown doesn't touch it. A sidewalks-only crew account lands on `/crew`.

**Setup:** `supabase/sidewalks.sql` (table, plus the `sections` / `before_photo` / `after_photo` columns). Already run.

# Relay: technical notes

## Structure

No build step. GitHub Pages serves `main` at the repo root under `/relay/`, so every URL in the app is relative (`./js/app.js`, `./sw.js`) and the manifest's `start_url`, `scope` and `id` are `/relay/`. `.nojekyll` stops Pages from running Jekyll.

```
index.html            shell: theme bootstrap, rail host, header, list/board outlet, dock, gate, popover/modal/toast hosts
app.css               tokens (light + dark), the floating canvas, components, phone layout
js/app.js             UI: rail, list, board, ticket panel, menus, search, dialogs, actions, auth gate, boot, sync
js/store.js           in-memory tables + the offline snapshot
js/model.js           statuses, types, rollup rule, 14-day rule, Jira parsing, project labels, labels
js/markdown.js        safe markdown subset for briefs, descriptions and steps
js/icons.js           Handoff mark, status glyphs, UI icons
js/skills.js          the Skills popover's rows (from cli/skills/*/SKILL.md)
js/config.js          Supabase URL + publishable key (public), schema, redirect target, VAPID public key
js/push.js            Web Push: state, turn on/off, send test, forget on sign-out
js/data/index.js      picks the adapter: ?demo → demo, otherwise supabase
js/data/demo.js       in-memory adapter that mimics the database triggers
js/data/sample.js     sample data for ?demo (the real projects, a sample Jira project, fictional tickets)
js/data/supabase.js   PostgREST + Realtime adapter for the relay schema
vendor/               supabase-js 2.116.0 UMD build (exposes window.supabase)
sw.js                 service worker
```

## Data layer

The UI talks to one adapter object. Both adapters implement:

- `start()` → `{ state, user?, message?, authNote? }`
- `signIn()`, `signOut()`, `onAuthChange?(cb)`
- `loadAll()` → rows of `project_groups`, `projects`, `tickets`, `events`, `sessions`, `ticket_files`, `ticket_docs`, `attachments` (an `attachments` table that isn't there yet, PGRST205 or 42P01, loads as none)
- `subscribe(onChange, onStatus)` → unsubscribe
- `insertProject`, `updateProject(id, patch)` (name, colour, group_id, sort), `insertGroup`, `updateGroup(id, patch)` (name, sort), `deleteGroup(id)`, `insertTicket`, `updateTicket(id, patch, { prevParentId })`, `insertEvent`
- `uploadAttachment(ticketId, file)`, `deleteAttachment(row)`, `attachmentUrls(rows, { download })` → `{ id: url }` (see Attachments)
- `savePushSubscription(row)`, `hasPushSubscription(endpoint)`, `deletePushSubscription(endpoint)`, `sendTestPush(endpoint)` (the demo adapter refuses the writes and reports no subscription)

Every write resolves to a list of changes `{ table, type, row, old? }`, which the store applies by primary key. Realtime delivers the same shape, so a change that arrives twice (once from the write's response, once from Realtime) lands once.

Rows keep their database shape everywhere: the UI reads `auto_key`, `display_key`, `parent_id`, `phase`, `need`, `description`, `brief`, `links`, `type`, `summary_plain`, `group_id`, `archived_at`, `done_at` and so on directly.

### What the database owns

The UI never writes these; the database computes them and the adapter returns the result:

- `seq`, `auto_key` (`KEY-n`, or `KEY-Rn` in a Jira project), `display_key`
- `done_at` (set on entering done, cleared on leaving it)
- a parent's `status` and `need` (rolled up from its children)
- `status` events in `events`
- `updated_by` (forced to `adam` for the signed-in user)
- moving a ticket to another project re-keys it there, keeps the old ID in `aliases`, and moves its children with it
- a new project's `group_id` when none is sent (the group whose `default_kind` is its kind, else the first group; never the Inbox)
- refusing to delete a group that still has projects (23001, shown as "That group still has projects. Move them out first.")

The UI writes `note`, `parent`, `archive` and `id` events itself.

Write errors are shown through `friendlyError()` in `js/model.js`: the `relay:` prefix of trigger messages is dropped, a 23505 ID clash and a 23514 rule violation (including the waiting-needs-a-need check) become plain sentences, and a network failure says nothing was saved.

The supabase adapter strips `id`, `seq`, `auto_key`, `display_key`, `created_at`, `updated_at` and `done_at` from every update, and after each write refetches the ticket, its parent (old and new), their children and their recent events, so the rollup is visible even if Realtime is down.

### Demo adapter

`?demo` uses `js/data/demo.js`: no network, no sign-in, no storage of edits. It reproduces the database rules: ID assignment, the ticket type check, a new project's default group, the group delete refusal, re-keying on a project move, `done_at`, the parent rollup, status events, the waiting-needs-a-need check, Jira fields only in Jira projects, the parent rules (same project, one level, not itself) and ID uniqueness across `auto_key`, `jira_key` and `aliases`. The rollup itself is `rollup()` in `js/model.js`:

waiting if any child waits (need = the first waiting child's need, by phase) → progress if any child is in progress or testing → done if all are done → next if any is next or done → backlog.

## Auth and app states

🚨 **The session is Relay's own.** The client sets `auth.storageKey: 'relay.auth'`. Every app on `adamnc02.github.io` shares one origin and this Supabase project, so the default key (`sb-<ref>-auth-token`) would make Relay read and refresh Listly's session. Refresh-token rotation then invalidates the other app's copy. Sign-out uses `scope: 'local'`, because the default `global` scope revokes every session of the account in every app on every device.

Google sign-in with `signInWithOAuth({ provider: 'google', options: { redirectTo } })`. `redirectTo` is derived from the page: origin plus the page's directory, never the query or fragment (`https://adamnc02.github.io/relay/` live, `http://localhost:8000/relay/` locally). Each target must be in Supabase → Authentication → URL Configuration → Redirect URLs, or Supabase silently falls back to the project's Site URL. Before redirecting, the attempt is recorded in `sessionStorage` (`relay:auth:attempt`); landing back without a session shows which address to check. A leftover `#access_token` fragment is cleared from the address bar.

`start()` resolves to one of these states, each with its own screen:

| State | Cause | Screen |
|---|---|---|
| `signed-out` | no session | Google button, link to the demo |
| `not-exposed` | PGRST106 on the smoke test | add `relay` in Project Settings → API → Exposed schemas |
| `not-setup` | PGRST205 / PGRST202 / 42P01 / 42883 / 3F000 | the schema or its tables are missing |
| `not-owner` | `relay.is_owner()` is false, or no projects visible | "This Google account isn't Relay's owner", with sign out |
| `offline` | network failure | the saved copy, read-only |
| `ready` | owner, schema reachable | the board |

The smoke test is a real `select id from projects limit 1` through the client (`db.schema = 'relay'`), followed by `rpc('is_owner')`.

## Realtime

One channel, `relay-board`, with a `postgres_changes` listener per table (`schema: 'relay'`, `event: '*'`). Each payload is applied to the store and the screen re-renders; an open ticket panel keeps the note being typed, the Jira field, focus and scroll position. When the channel recovers from `CHANNEL_ERROR` / `TIMED_OUT` the app reloads everything once. It also reloads when the page becomes visible again.

`startLive()` opens the channel; each call replaces the previous one, and status reports from a replaced channel are ignored.

## Pull to refresh

Pulling down on the List or Board (touch only) shows a strip under the header (`#ptr`) that opens with the pull: "Pull to refresh", then "Release to refresh" once it is 64px tall (half the finger's travel, capped at 110px). Releasing past that shows "Refreshing…" for at least 450ms while the app replaces the Realtime channel (`startLive()`) and reloads everything (`refresh()`). Offline (read-only) it retries the connection like the offline strip's Retry. On `?demo` it re-renders.

- It arms only when the touch starts in the main pane with the page at the top (`window.scrollY` and `#out.scrollTop` both 0), and with no ticket panel, modal or phone rail open.
- A sideways move before the pull starts (scrolling the board on a tablet) or an upward one disarms it, so it never takes a horizontal scroll.
- It listens to touch events only, so desktop mouse drag and drop is never affected.
- Once pulling, `touchmove` is `preventDefault`ed (a non-passive listener), which stops the browser's own overscroll and its native pull to refresh.

## Layout

- **One floating canvas.** `body` and `.app` are the ground colour (`--ground`). The rail sits on it with no border; the list or board is one panel (`.pane`, 16px radius, 8px from the window's top, right and bottom edges). `.app` is a three-column grid: rail, pane, dock.
- **The ticket panel** renders into `#drawerhost` (`.dock`, the grid's third column):
  - above 1100px, `.app.docked` gives the dock 608px (600px plus an 8px gap) and the panel sits in the grid beside the list, with no scrim. The list stays usable and the open ticket's row or card is selected. rows show only their time, and the header's New ticket button shows only its icon;
  - from 761px to 1100px, the panel is a fixed overlay drawer on the right with a scrim;
  - at 760px and below, it is a bottom sheet 54px from the top, with a grabber, and the tabs show as sections one under another.
- **Previous / Next** step through `st.order`, the tickets in the order the current list or board drew them (each group's rows and phases; or column by column).
- **Popovers** (menus, the account menu, Skills, search) render one at a time into `#pophost`. Escape or a click outside closes the open one, and focus returns to the control that opened it (found again by id if a re-render replaced it). Menus move focus with the arrow keys.
- **Keys**, ignored while typing in a field: `/` and `Cmd`/`Ctrl`+`K` open search, `[` collapses or expands the rail (not on a phone), `?` toggles Skills. Escape closes the top-most popover, dialog, ticket panel or phone rail, in that order.

## View defaults and stored preferences

Every key is read and written inside try/catch; the app renders the same without storage.

| Key | Holds |
|---|---|
| `relay-view-3` | `list` or `board`. The app opens on **List**. The key changed when the default became List, so a choice saved under the earlier keys (`relay-view`, `relay-view-2`) is ignored |
| `relay-rail-collapsed` | `1` when the rail is the 64px icon rail (desktop only) |
| `relay-rail-fold` | `{ groupId: true }` for folded rail sections. Unset, the group whose `default_kind` is `app` starts folded and the rest open |
| `relay-ticket-tab` | the ticket panel's last tab: `brief`, `attachments`, `sessions`, `files`, `links` or `activity` |
| `relay-theme` | `light`, `dark` or `system` (default) |
| `relay:jira-base` | the last pasted Jira origin |

- **Appearance.** An inline script in `index.html`'s `<head>` reads `relay-theme` before the CSS paints and sets `document.documentElement.dataset.theme` for `light` or `dark`; `system` leaves it unset, so `prefers-color-scheme` applies. The dark tokens are written twice in `app.css`, under `@media (prefers-color-scheme: dark)` guarded by `:root:not([data-theme="light"])` and under `:root[data-theme="dark"]`. Both `theme-color` meta tags are set to the active `--ground`, on load and on every change.
- **Project colours** are each project's own `colour`, set as `--pc` on a `.sq` square. In dark mode the square is `color-mix(in oklch, var(--pc) 78%, white)`, so the stored colours need no dark copies.
- **Rail counts** are open tickets only: not done, not archived, not hidden, never a parent (`openCount()`). Archived counts the tickets that view shows.
- **Rail sections** come from `project_groups`, in `sort` order, each listing its projects by `sort`. The Inbox, and any project without a group, follow on their own. A folded section still lists the project currently being viewed and shows its open total.
- Exactly one rail item (the current view) is marked `aria-current="true"`: a raised white pill in light, `#1E222A` with a faint ring in dark.
- **Version.** The account row's second line (`#sidever`) is the running service worker's `VERSION` ("v19"), asked for with a `{ type: 'relay:version' }` message on a `MessageChannel`. A worker without that reply is read from the newest `relay-shell-*` cache name. It refreshes on `controllerchange`. It waits at most 3 s for `serviceWorker.ready` (which never settles when no worker is registered) and 2 s for the reply; the cache fallback sorts by the number in the name. No version found: the line is empty.
- **Session live** on a board card: one of the ticket's sessions has no `ended_at` and started under 12 hours ago. A session that ended without its end hook never gets an `ended_at`, so the 12 hours keep a crashed session from showing as live for ever.

## Ticket type, Draft update, Projects and groups

- **Description.** `tickets.description` is the owner's own words on what the ticket is for; the brief is Claude's, replaced whole by `relay brief`, so the two never share a field. The database refuses `claude_relay` setting or changing it (`tickets_b_description_rule`, 23514). The panel renders it with `renderMarkdown()` in its own section (`descSection()`) after the title and the waiting box and before the properties, so it shows whatever tab is open. The New ticket dialog's optional Description is sent only when not empty; saving an empty description writes `null`. While it is being edited the draft is held in `st.descDraft` (`{ id, value }`), so a live update that re-renders the panel keeps the text being typed; opening another ticket drops the draft. `relay get` prints it above the new notes and the brief.

- **Type.** `tickets.type` is `dev` or `bug`. A bug shows a 13px bug icon (`role="img"`, `aria-label="Bug"`) before its title in rows, cards, search and the panel; dev shows nothing. The panel's Type picker and the New ticket dialog's Dev / Bug choice write it. A phase has its own type.
- **Draft update** fills two templates (email, Teams) for each of two readers: **Non-technical** from `tickets.summary_plain` (`relay summary`) and **Technical** from `tickets.summary_tech` (`relay summary --tech`, which may name systems, tables, fields and measures). Claude sessions write both in the owner's voice ("I", "we"), at each phase end and at `/close`; `DRAFT_AUD` in `js/app.js` maps each reader to its field, label and command. Each also gets one line chosen by the ticket's status (`NEXT_LINE`). The need is not quoted: it is written for the owner, not for a reader outside the work. Email: an `Update: <title>` subject, "Hi [NAME],", the summary, "What happens next: …", a closing line and "Thanks, Adam". Teams: the title, the summary and the status line, with no greeting or sign-off. Edits in each of the four drafts are kept while the dialog is open; nothing is saved or sent. A reader with no summary shows the command that writes one (`relay summary [--tech] --key KEY`) and Copy is disabled.
- **Projects and groups** writes through `updateProject`, `insertGroup`, `updateGroup` and `deleteGroup`, one change at a time, re-rendering after each. A drag rewrites the `sort` of every row it reorders, in steps of 10, and moves `group_id` when a project changes group.
- **A project's kind follows its group.** A project moved (dragged, or its Group menu) into a group with a `default_kind` gets that `kind` in the same update (`kindPatch()`); each row also has a Kind menu. The database re-keys the project's tickets (`projects_rekey`: `KEY-n` ↔ `KEY-Rn`, the old ID kept in `aliases`), so `updateProject` returns the project's tickets refetched with it. A Jira project with a ticket carrying `jira_key` or `jira_url` stays Jira: the move skips the kind, and the Kind menu's refusal (`projects_before_update`, 23514) shows as a toast. Without this, a new project dragged into the Jira group stayed an app project and its tickets had no Jira property. Deleting a group with projects first asks for a target group, moves its projects there, then deletes it. The Inbox can't be dragged or grouped.
- **Project labels.** `projLabel()` shows `KEY - Name`, or just the key when the name is empty or equals the key (a Jira project created from a link is named after its key). Pickers and the New ticket dialog use it.

## Open in Claude Code

The ticket panel's **Open in Claude Code** is a link to `claude-cli://open?q=Continue%20KEY.&cwd=<folder>` (`claudeLink()` in `js/model.js`). Claude Code registers that scheme the first time it runs interactively on a computer (macOS, Windows, Linux; the `disableDeepLinkRegistration` setting turns it off). The handler opens a new terminal in `cwd` with `q` typed in and waits for Enter. It has no resume parameter, so every launch is a fresh session that loads the ticket from `Continue KEY.`. A browser without the handler does nothing, or shows its own error. A toast says to press Enter.

- **The device.** `clientOS()` reads the user agent: `mac`, `windows` or `linux`; `null` on iPhone, iPad (a Mac user agent with touch points) and Android, which have no CLI. There the row offers only **Copy command**, for the OS of the newest recorded session.
- **The folder** (`launchPlan()` in `js/app.js`, `launchFolder()` in `js/model.js`): the `cwd` of the ticket's sessions, together with its phases' (for a parent) or its parent's and sibling phases' (for a phase), newest first. Then the project's `paths`, then any session `cwd` in the project. Only paths of this OS's kind count (`pathKind()`: a drive letter or UNC path is Windows, `/…` is POSIX). Temp folders (`/tmp`, `/private/var/folders`, `%TEMP%`) and the desktop app's scratch workspaces are skipped. A `cwd` inside `<repo>/.claude/worktrees/<name>` is cut back to the repo, since the worktree may have been removed. A `cwd` at or inside any project's path (longest match, case-insensitive on Windows) opens at that path.
- `relay.projects.paths` holds Mac paths only (the work laptop maps folders in its local `paths.json`), so on Windows the folder always comes from a recorded session.
- **Copy command** (`claudeCommand()`): `cd '<folder>' && claude --remote-control KEY "Continue KEY."` on a Mac or Linux, with `'` escaped as `'\''`; on Windows the PowerShell form `cd '<folder>'; claude --remote-control KEY "Continue KEY."`, with `'` doubled. `--remote-control [name]` starts the session with Remote Control on, named after the ticket (a name that isn't letters, digits, `-` and `_` is left out, and so is the option).
- 🚨 **The deep link can't turn Remote Control on.** Claude Code's `claude-cli://open` handler reads only `q`, `cwd` and `repo`. A session it opens has Remote Control only when Claude Code's own setting `remoteControlAtStartup` ("Enable Remote Control for all sessions" in `/config`) is on, on that computer.

## Attachments

Files on a ticket live in the private Storage bucket `relay-attachments` (50 MB each, any type), one row each in `relay.attachments`; see silver-octo-invention `docs/relay-SUPABASE.md` → Attachments.

- **Upload.** `uploadAttachment` first checks there is a session (a lapsed one would upload as `anon` and be refused: MIGRATION-LESSONS §77), puts the object at `<ticket id>/<uuid>/<name>` (the name with characters Storage refuses replaced by `_`; the row keeps the name as it was), then inserts the row. If the row is refused, the object is removed again, so the bucket holds no file without a row. The app refuses a file over 50 MB before sending it; the bucket refuses one too.
- **Delete** removes the object through the Storage API, then the row. 🚨 Nothing in SQL can delete an object (MIGRATION-LESSONS §70), so the order matters: a row deleted first would leave an object nothing points at.
- **Links.** The bucket is private, so every link is a signed URL, made for 10 minutes (`createSignedUrls`, one request for the open ticket's files) and reused for 8 (`attUrls` in `js/app.js`). They are signed whenever the panel shows a ticket with files, because the phone shows every section at once. Opening a file before its link is ready opens a blank window first, inside the tap, and points it at the URL when it arrives, so the browser doesn't block it as a popup. **Download** asks for a URL signed with `download: <name>`, so Storage sends it as an attachment under its own name.
- **Drop.** Files dragged onto the ticket panel (`.drawer`) are uploaded to that ticket and the Attachments tab is shown. Only drags carrying `Files` are taken, so dragging text or a card is unaffected.
- **Paste.** One `paste` listener on the document (`onPaste`). It acts only with a ticket open, no dialog or popover showing, and the clipboard carrying files; otherwise the browser pastes as usual. Pasted into a text box (the note, the description, the title), a clipboard that also carries text keeps its text in the box: a copied spreadsheet cell or web page carries an image of itself as well. A paste anywhere outside the ticket panel (search, a menu) is ignored. **Paste** (the button) reads `navigator.clipboard.read()`, takes each item's image type (else its first non-text type) and uploads it. It shows only where `clipboard.read` exists in a secure context, so not in Firefox, not on LAN http, and not on `?demo` over plain http other than localhost. iOS shows its own Paste bubble, and a refusal is a `NotAllowedError`.
- **Pasted names.** Browsers name every pasted image `image.png`; a file named `image.<ext>`, or with no name, is renamed `Screenshot YYYY-MM-DD HH.MM.SS.<ext>` (local time, with ` (2)` and so on for several at once). A pasted file with a real name keeps it.
- **Thumbnails that can't be drawn** (a damaged file, or HEIC in Chromium) fall back to the file icon with the extension.
- **While uploading** each file shows as a pulsing row (`st.uploads`) until its row arrives; files go up one after another.
- **Demo.** The demo adapter keeps uploads as blob URLs in the tab (nothing leaves the browser) and LST-7 carries two sample files built from `SAMPLE_FILES` in `js/data/sample.js`.

## Phone layout (max-width 760px)

- The rail becomes a slide-in drawer opened from the menu button. Choosing a view in it leaves it open: the highlight moves and the screen behind it updates. It closes with the menu button at the top of the drawer (`#railclose`), a tap on the scrim, or Escape. **Notifications** closes it, because it opens a panel.
- The header (`.phead`) is the menu button, search and your avatar (which opens the account menu as a sheet), then a large title row with the count and an icon-only List / Board switch. A floating **New ticket** button sits bottom right over a fade from the ground colour (`.fabfade`, its own fixed layer one below the button, hidden with it).
- 🚨 **The document scrolls, not an inner panel.** The header is sticky, padded by the top safe-area inset, with a blur behind it. iOS draws its blur under the status bar according to the page's own scroll position, so it only appears once content moves beneath it. With an inner scroller (the desktop layout) the page never scrolls, and iOS showed the blur over the header at rest.
- The header gains a soft shadow (`.phead.scrolled`) only once the content has scrolled. This uses the window scroll on a phone and `#out` on desktop.
- The status groups are white rounded cards of rows, 56px or taller, with the ID and project on a second line.
- The **board stacks its six columns** in one vertical scroll, with no sideways scrolling. An empty column shrinks to its heading. Drag and drop is for desktop; on a phone, status changes from the ticket panel.
- Every control in the ticket sheet and menus is at least 44px tall.
- **The status bar is the app's own.** `apple-mobile-web-app-status-bar-style` is `black-translucent`: an installed app draws under the status bar, so the strip shows the header's ground in the app's chosen theme, follows a theme change straight away, and iOS picks the clock and battery colour from it. With `default`, iOS paints an opaque strip itself and it doesn't follow the in-app Light / Dark choice. The header, rail drawer, sheets and banners pad by `env(safe-area-inset-top)`. In the installed iPhone app (`navigator.standalone`) the page declares no `theme-color` and no `color-scheme`, as BLOC: the inline `<head>` script removes both `theme-color` tags and adds `.ios-app` to `<html>`, where `app.css` sets `color-scheme: normal`. Native controls there draw in their light style; every control the app shows has its own colours. Safari tabs and other platforms keep the tags, kept in step with `--ground`, and `color-scheme` follows the theme.
- 🚨 **iOS reads the status-bar tag only when the app is added to the Home Screen.** An icon added before it changed keeps its old opaque strip: the top safe-area inset measures 0, the page starts below the bar, and nothing the page does changes the strip's colour until the app is relaunched. The fix on a phone is to remove the icon and add Relay to the Home Screen again (a new install, so sign in and turn notifications on again).
- **No zooming anywhere.** The viewport tag sets `maximum-scale=1, user-scalable=no`; `html` has `touch-action: pan-x pan-y` (no pinch or double-tap zoom); `gesturestart`/`gesturechange` are cancelled, because Safari ignores `user-scalable=no` for pinch. Every `input`, `textarea` and `select` is 16px on a phone: iOS zooms into a focused field under 16px.

## Offline

After every load and change the store is saved to `localStorage` (`relay:snapshot:v1`, debounced, wrapped in try/catch). If the network is down at start, the app loads that copy, shows an "Offline" strip with the copy's age, and disables every write. The `online` event retries. Sign-out clears the copy.

## Service worker

`sw.js`, scope `/relay/`.

- Cache name `relay-shell-<VERSION>`; bump `VERSION` when the shell file list changes. Old `relay-shell-*` caches are deleted on activate.
- Install precaches the shell (HTML, CSS, every module, the vendored client, icons). It doesn't call `skipWaiting()`: a new version waits. The first install has no previous worker, so it activates at once.
- **New version bar.** `watchUpdates()` in `app.js` shows `.updbar` ("A new version of Relay is ready", **Update**) when the registration has a waiting worker, on load or when an `updatefound` worker reaches `installed` while a controller exists. It calls `reg.update()` every hour and when the page becomes visible after 10 minutes or more. **Update** posts `{ type: 'relay:skip-waiting' }` to the waiting worker; the page reloads on `controllerchange`, but only after Update was pressed, because the first install's `clients.claim()` fires `controllerchange` too. The bar sits at the bottom (above the New ticket button on a phone), and toasts move up above it.
- Same-origin GETs are network-first with `cache: 'no-cache'`, so a new deploy is picked up on the next load; the cache answers only when the network fails. Navigations fall back to the cached `index.html`, which also serves `?demo` offline.
- **Fonts.** Geist and Geist Mono come from Google Fonts and is kept in its own cache, `relay-fonts`, which isn't versioned and survives a `VERSION` bump. The stylesheet (`fonts.googleapis.com`) is network-first; the font files (`fonts.gstatic.com`, versioned URLs) are cache-first. Both are requested with CORS (the stylesheet `<link>` and its preconnect carry `crossorigin`), and only `cors` responses are stored, never opaque ones.
- Every other cross-origin request (the Supabase API, Realtime) is never intercepted or cached. The only row data on the device is the app's own snapshot.

- `push` shows the notification the `relay-push` Edge Function sent (`{ title, body, tag, url }`). It always shows one, even for an unreadable payload (title "Relay"), because iOS penalises a push that shows nothing. It also hands every push to the page for an in-app banner (see "A push while Relay is in front"; it doesn't show on the iPhone).
- `message` `{ type: 'relay:version' }` replies on the message's port with `{ version: VERSION }`.
- `notificationclick` closes the notification, writes `{ url, at }` to Cache Storage (`relay-open-intent`, key `__open-intent`), then focuses an open Relay window and posts `{ type: 'relay:open', url }` to it, or opens a new window at the URL. A URL outside the worker's scope is replaced by the scope.

## Push notifications

A notification arrives when a ticket enters **Waiting for me**. The server side is in `silver-octo-invention`: migration `20261112220000_relay_push.sql` (a trigger on `relay.tickets` queues the push in `relay.push_outbox`; never for a parent, whose status is rolled up) and the Edge Function `relay-push`, called every minute by pg_cron while something is queued. See that repo's `docs/relay-SUPABASE.md` → Push.

- **Notification.** Title `<display key> <title>`, body the ticket's need, URL `https://adamnc02.github.io/relay/?t=<display key>`, tag `relay:<ticket id>` (a later entry of the same ticket replaces the earlier notification).
- **The control.** The rail's **Notifications** row (above the account footer; in the phone drawer) shows On, Off, Blocked or Demo, and opens a panel with Turn on / Turn off, Send test (when on) and the iPhone rule. States from `pushState()`: `demo`, `needs-home-screen` (iOS outside a Home Screen app), `unsupported`, `blocked` (permission denied), `on` (a subscription in this browser **and** its row on the server), `off`, `unknown` (the server check failed).
- **Turn on** asks for permission first (iOS shows the prompt only from a tap), subscribes with `VAPID_PUBLIC_KEY` from `js/config.js` (the project's key pair; the function signs with the matching private key), and upserts `{ endpoint, p256dh, auth_key, user_agent, failed_count: 0 }` into `relay.push_subscriptions` on `endpoint`. A subscription made with a different key is replaced.
- **Turn off** deletes this device's row by endpoint and unsubscribes. **Sign out** does the same first (time-boxed to 3 s, never blocking the sign-out), so a signed-out device gets no ticket titles.
- **Send test** calls `relay-push` with `{ mode: 'test', endpoint }` and the session's JWT; the function sends a fixed message to that one device if the caller is the owner. The toast reports sent, expired (gone), not registered or refused.
- **Demo.** The control and panel render; the panel says the demo can't subscribe and Turn on is disabled.

### Opening a ticket from a notification

Three routes, because on iOS a tap can reach the page by any one of them or none:

1. **`?t=KEY`** on load. After the board loads, the key (case-insensitive) is matched against `auto_key`, `jira_key`, `display_key` and `aliases`, the ticket panel opens, and `t` is removed from the address (other parameters, such as `demo`, stay). An unknown key shows "KEY isn't on this board."
2. **`postMessage`** `{ type: 'relay:open', url }` from the worker to an open window.
3. **The Cache Storage note**, read on start, `focus`, `pageshow` and `visibilitychange` (visible), and every 1.5 s while the page is visible, then deleted. A note older than 10 minutes is ignored.

On the iPhone Home Screen app, a tap on a notification while Relay is already in front reaches none of these: iOS doesn't deliver `notificationclick` to the worker then, so no note is written and no message is sent. The ticket is still in Waiting for me. The in-app banner below was built for this case but doesn't show on the iPhone.

If none arrives, the ticket is still in Waiting for me.

All three go through `openByKey()`. When the ticket is found it first closes whatever is in `#modalhost` (the Notifications panel, a form) by clicking its cancel control, so a pending `ask()` resolves as cancelled, and then opens the ticket panel. A modal sits above the ticket panel, so leaving it open would hide the ticket.

### A push while Relay is in front

On every `push` the worker also:

- writes `{ type: 'relay:push', title, body, url, at }` to Cache Storage (`relay-push-note`, key `__push-note`), and
- posts the same object to every window inside its scope.

The page, not the worker, decides whether it was in front when the push arrived. The page keeps `frontSince`, the time it last became visible (`Infinity` while hidden). It shows the push only if the page is visible, `at` is no earlier than `frontSince` minus 4 s (grace, in case iOS briefly hides the page as the notification drops down), and `at` is under 2 minutes old. Anything else is dropped, so a page brought to the front by a tap, or coming back later, shows no banner for an earlier push.

The banner (`#pushbar`) shows the notification's title and body, **Open** (when the URL carries `?t=KEY`) and ×. **Open** hides the banner and goes through `openByKey()`, so it opens the ticket over any open panel. The note is read on start, on `visibilitychange` (visible) and every 1.5 s while the page is visible, then deleted. The message deletes the note, so one push shows one banner.

**On the iPhone the banner doesn't show.** In the live test on the Home Screen app with Relay in front (2026-11-13), the notification arrived but no banner appeared. That held with both versions: the worker filtering on `visibilityState` (v9), and the worker handing over every push with the page deciding (v10). The cause hasn't been found: either the worker's note or message doesn't reach the page, or the page doesn't pick up the note. On `?demo`, a note written by hand shows the banner. It hasn't been tested with a real push on desktop or Android.

## Markdown

Briefs are rendered by `js/markdown.js`. All text is HTML-escaped first; the renderer then produces only headings, paragraphs, bullet and numbered lists, fenced code, pipe tables, inline code, bold, italic and links. A table needs a header row and a `|---|` delimiter row with the same number of cells (`:---:` and `---:` align a column); a `|` inside a code span or written `\|` stays in its cell. A numbered list split by a fenced block carries on counting (`<ol start>`). `emailHtml()` renders the same subset for the clipboard, with every style inline (mail clients drop stylesheets and classes), single line breaks kept as `<br>`, and no Copy buttons. `copyRich()` in `app.js` writes it as `text/html` beside the `text/plain` source in one `ClipboardItem`, so Outlook and Teams paste tables as tables; it falls back to plain text where `clipboard.write` is missing or refused. Draft update's Copy always copies rich; a code block's Copy does when the block holds a table (`hasTable()`). Every fenced block gets a **Copy** button (`.md-cp`); with `{ copyInline: true }` (the Waiting for me tab) inline code is a `.md-ci` button that copies its text. One delegated click listener in `app.js` handles both, so the renderer stays a pure string function. Links are kept only for `http:`, `https:` and `mailto:`, and open in a new tab with `rel="noopener noreferrer"`. Link URLs in `links` jsonb follow the same rule.

## Filing a ticket

A session files a new ticket in its project when it knows it; one with no fitting project lands in the Inbox (`INB`). The ticket panel's **Project** picker moves a ticket into any project, or into a new one (**New project…**). A new project is `kind 'app'`; its key is the one typed, or one made from the name (the initials of several words, or the first three letters of one), and must match `^[A-Z][A-Z0-9]{1,9}$` and be unused. Its colour is the first of `APP_COLOURS` not already used by a project. A move re-keys the ticket in the new project, keeps the old ID in `aliases`, takes a parent's phases with it, and logs an `id` event. A phase shows its project as text: it moves only with its parent. A Jira-linked ticket can't move into an app project until the link is removed.

## Jira

- The **Jira** and **Relay ID** properties, and the … menu's **Link Jira issue** / **Remove Jira link**, show on tickets in Jira projects and in the Inbox (`INB`); app tickets never show them. Linking a Jira issue to an Inbox ticket moves it into that Jira project.
- A pasted URL's key is found in `?selectedIssue=KEY-1`, `/browse/KEY-1` or anywhere in the URL. A bare key gets its link from the project's `jira_base` or the last pasted Jira origin (`localStorage` `relay:jira-base`).
- Pasting a Jira issue URL into search and pressing Enter opens the ticket with that key, or creates one in that Jira project, creating the project (`kind 'jira'`, colour `#64748B`, `jira_base` from the URL, named after its key) if it doesn't exist; the toast then offers **Rename**. A key whose prefix is an app project is refused.
- A Relay project key must match `^[A-Z][A-Z0-9]{1,9}$`, but a Jira prefix may contain `_` or be longer. `jiraProjectKey()` maps it (drop non-alphanumerics, cut to 10), so `DATA_PLATFORM_X-7` lands in project `DATAPLATFO`, named `DATA_PLATFORM_X`. The ticket's `jira_key` keeps the `_`.
- Linking a key from another Jira project moves the ticket there (and its phases with it). A phase can't move on its own.
- Several tickets may link to one Jira issue (silver-octo-invention migration `20261113160000_relay_shared_jira_delete.sql`); a Jira key still can't be another ticket's `auto_key` or alias. They share a display ID, so the list shows each one's auto key beside it. Search, Enter on that key opens the ticket when only one links it and otherwise leaves the filtered list showing them all; `?t=KEY` prefers a ticket's own ID, then the first linked one.

## Icons

`icon.svg` is the master (Handoff: `#2A5BD7` tile, white chevron, `#FFAD5C` chevron, rx 112 on 512). `favicon.svg` is the same mark full-bleed. PNGs are rendered from the SVG in headless Chromium: `icon-192.png` (rounded, transparent corners), `icon-512.png` (full-bleed square, `any maskable`, mark inside the 80% safe zone), `apple-touch-icon.png` (180, full-bleed, opaque), `favicon-32.png` (full-bleed, opaque).

## Traps

- **Notification permission is per origin, the subscription per service worker scope.** Every app on `adamnc02.github.io` shares the permission: a phone that allowed Listly shows no prompt for Relay, and turning notifications off for the site in iOS Settings turns them off for every app there. Relay's subscription and its rows are its own.
- **A changed `sw.js` can disturb an iPhone's push subscription.** After a worker change, if notifications stop or taps stop opening tickets, turn notifications off and on in the panel and send a test.
- **One Home Screen icon per app when testing push.** Each icon is its own app, with its own worker, storage and subscription.

- **Enter that opens the panel also closes it.** The panel focuses its close button on open; without `preventDefault()` on the keydown, Chromium delivers the same Enter to that button. Both Enter handlers (search, focused row) prevent the default.
- **Board columns sized to their text.** `min-width: max-content` on the board grid makes every `minmax(140px, 1fr)` column as wide as its longest unwrapped title (over 500px). The board's min-width is the six 140px minimums plus gaps instead, so all six columns fit beside the expanded rail at 1280px; card rows and titles wrap inside a narrow column.
- **Duplicate element IDs in dialogs.** A modal field with id `m-title` collided with the modal heading; the heading is `m-heading`.
- **`crypto.randomUUID` needs a secure context.** It is missing on LAN http, so `uuid()` in `js/model.js` falls back to `getRandomValues`.
- **Stale modules.** Serve locally with `Cache-Control: no-store`; the service worker itself fetches with `cache: 'no-cache'`.
- **Headless drag and drop.** Playwright's one-shot `dragTo` can start the drag on the wrong card; driving the mouse in steps works.
- **Simulating pull to refresh.** Playwright's `touchscreen` only taps. Send `Input.dispatchTouchEvent` (touchStart, several touchMove, touchEnd) through a CDP session, in a context with `hasTouch`.

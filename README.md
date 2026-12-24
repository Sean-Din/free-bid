# Freelancer Bid Assistant

Two Chrome / Edge extensions that work together:

| | Folder | Runs on | Does |
|---|---|---|---|
| **B1** | `b1-ai/` | claude.ai and/or chatgpt.com | Receives project details from B2, types them into your pinned **BID** chat, waits for the answer, sends the bid back to B2 |
| **B2** | `b2-freelancer/` | freelancer.com project pages | Adds **Copy project** and **Write bid** buttons (bottom-right) |

- **Copy project**: copies the project title, URL, **project type (Hourly / Fixed price)**, exact budget (e.g. `$15.00 – 25.00 USD per hour`), description and skills to the clipboard.
- **Hourly projects**: the amount filled in is an hourly rate. `$25/hr` is used as is, and `$150 (6 hours)` becomes $25/h. A plain fixed price on an hourly project counts as failed, and the Bid button stays grey.
  The delivery time is skipped on hourly projects, because their bid form has none; the weekly limit stays as Freelancer sets it.
- **Write bid**: copies the project and sends it to B1. B1 returns Claude's full reply, and B2 picks out the parts and fills the bid form:

  ```
  Profile: Logo • UI/UX • Illustration • Book Cover • Figma · $75 (3 h) · 2 days   -> profile "Design", Bid Amount 75, delivered in 2 days
  ```text
  Hi there, ...                                                                    -> the code box goes into "Describe your proposal"
  ```
  Notes for you ...                                                                -> ignored
  ```

  Nothing is submitted. You review the form and place the bid yourself.

### Your profiles (B2 popup → Profiles)

Enter one profile per line as `label: profile`. The label is what the BID chat writes after `Profile:`; the profile is the name in Freelancer's *Select a profile* list. The text after the **last** colon counts as the profile. For example:
```
WordPress & Shopify Expert | WooCommerce • Elementor: WordPress
Software Consultant | Web Platforms • SaaS • AI: General
```
Your list replaces the defaults. Leave the box empty, or click **Use default**, to use the default profiles below.

### Default profile mapping (`b2-freelancer/parse.js`, `PROFILES`)

| Profile in Claude's reply | Option in "Select a profile" |
|---|---|
| Software Consultant \| Web Platforms • SaaS • AI | General |
| iOS & Android App \| React Native • Flutter • SaaS | Mobile |
| AI Automation Engineer \| Chatbots • n8n • GHL | AI & automation |
| Logo • UI/UX • Illustration • Book Cover • Figma | Design |
| 2D/3D CAD \| AutoCAD • Civil • Blender 3D Rendering | CAD |
| Game Dev \| Unity • C# • Unreal • Roblox • Blender | Game |

Shortened labels such as "Game Dev | Unity" still match. If the profile doesn't match any row, the profile is left as it is.
Timelines in hours, weeks or months are converted to days (3 weeks becomes 21).

## Install

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and select `b1-ai/`. Do the same for `b2-freelancer/`.
3. B2 finds B1 by its name, so the extension IDs don't matter. Chrome will say both can "manage your apps, extensions and themes". They need that only to find each other.
4. Click the **B2** toolbar icon and then **Check** to confirm everything is connected.

## Set up B1

The B1 popup has two tabs, **Claude** and **ChatGPT**. Each has its own on/off switch (*Write bids with …*), pairing code, BID chat and settings,
so they run separately: use one of them, or both side by side (e.g. Claude for one relay, ChatGPT for the other).
If both have the same pairing code, whichever is free takes the next bid. When B2 is in the same Chrome without a pairing code, Claude is used if it is on, otherwise ChatGPT.
The steps below are for Claude; for ChatGPT do the same on chatgpt.com in the **ChatGPT** tab.

1. Log in to claude.ai and open your pinned **BID** chat.
2. Click the B1 toolbar icon, then **Use current tab** and **Save**.
   If you skip this, B1 looks for a sidebar chat named `BID` and remembers it.
3. Optional settings:
   - **Message template**: `{project}` is replaced with the project text. For example: `Write a bid for this project. Reply with the bid text only.\n\n{project}`
   - **Switch to the Claude / ChatGPT tab while writing**: off by default. The chat runs in a background tab.
   - **Timeout**: default 240 s.

Keep a claude.ai tab open (or let B1 open one). B1 sends the message as you, in your own logged-in session.

## Use

Open a project page on freelancer.com and click **Write bid** (top right). A one-line alert at the top center shows progress and then the result. It hides by itself (it stays while your mouse is over it), and × closes it:

- **Success:** the profile matched one of your 6 profiles *and* Claude's reply had a code box. The form is filled, and the alert shows a **Bid** button.
  Clicking **Bid** clicks **Place Bid**. With **Tick SEALED when placing a bid** on in the B2 popup (off by default), it first ticks **SEALED** under Optional Upgrades. Nothing else is ticked.
- **Failed:** there was no code box, or the profile didn't match. The alert lists why. Whatever could be filled is filled, but the Bid button stays grey (inactive), so you place the bid yourself.

## B1 on a VPS, B2 on your PC

1. **On the VPS**, run one command per person, each with their own port:
   ```bash
   sudo bash relay/setup.sh mauro 9111
   sudo bash relay/setup.sh ricardo 9222
   ```
   It installs everything, keeps that person's relay running (also after reboots) and prints a **pairing code** like `203.0.113.7:9111/9f3c…`.
   After an update, `sudo bash relay/setup.sh` alone sets up everyone again.
   Without sudo: `relay/run.sh` starts all relays in the background, `relay/run.sh stop` / `restart [name]` stops or restarts them. These don't survive a reboot.
2. Paste the pairing code into the **B1** popup (in the VPS Chrome) and the **B2** popup (on your PC), and click **Save** in each.
3. B2's popup should say **All good ✓**.

If your VPS provider has its own firewall or security group, allow each person's TCP port there. Chrome on the VPS must keep running and stay logged in to claude.ai.
To use B1 and B2 in the same Chrome again, clear the pairing code.

Advanced: the relay uses plain HTTP. For HTTPS, put it behind your own domain (e.g. `caddy reverse-proxy --from bids.example.com --to 127.0.0.1:8787`) and use `https://bids.example.com/<token>` as the pairing code.

## Typing your chat replies (B2)

In a Freelancer chat box, copy your answer and press **Ctrl+Shift+V**, or click the small **⌨ Type** button above the box.
B2 types the text in at a human pace, so the client sees "typing…". It pauses after punctuation and now and then makes a typo that it backspaces and corrects.
It never presses Enter: line breaks are inserted without sending, and you send the message yourself. **Esc**, or typing yourself, stops it.
Normal **Ctrl+V** still pastes instantly. Set the speed (words per minute, default 150, up to 400) and typos on/off in the B2 popup.

## Auto bot and message alerts (B2 popup)

- **Start bot / Stop bot**: the bot listens to Freelancer's **live feed**, the same real-time channel freelancer.com uses for its "VIEW NEW PROJECTS" button
  (`wss://notifications.freelancer.com`, logged in with your session and subscribed to your skills). New projects arrive the moment they're posted. There's no timer and no repeated list requests.
  The skills come from the **Search page** in *Bot settings* (`…/search/projects?projectSkills=3,9,…`), or from your profile if the URL has none. That page stays open in a tab, so keep it open.
  Bids are placed in a second tab, the **bid tab**, which the bot reuses: after each bid it moves to the next project instead of opening a new tab.
  It keeps projects posted after Start that match the filters:
  - fixed budget over $260, or hourly rate over $16 (other currencies are converted to USD);
  - client from an **allowed country** (*Bot settings → Allowed client countries*, one per line; default: US, Canada, Mexico, Australia, New Zealand, Hong Kong, Taiwan, China, Singapore, Saudi Arabia, UAE, Cyprus, Georgia, Qatar, Turkey, South Africa, Morocco and most of Europe). Checked through Freelancer's user data; when that has no country, the project page's *About the client* box is read, and if no country is found there either, the project is skipped. Other spellings (USA, UK, Czech Republic, Türkiye, Macedonia, Holy See…) are recognized;
  - currency not in *Skip currencies* (default `INR`);
  - no **skip word** in the title, description or skills (*Skip projects with these words*, one per line: adult, political, illegal, dating, stamp / PE, local / onsite, delivery drivers, virtual assistant, full-time jobs, daily meetings, camera / face, live coaching…). Whole words only, plurals match, a line in CAPITALS (`PE`, `VA`) matches only capitals. Checked when the project arrives, and again with the full description on the project page before Claude is asked.
  *Default filters* fills the three boxes with the defaults again. An empty country box means all countries.
  *Bot settings → Find new projects by → Checking on a timer* is still available as a fallback.
  Matches go onto a **stack** (saved, so a browser restart doesn't lose it). Checking continues while a bid is running, so new posts aren't missed.
  The bidder always takes the **newest** project from the top (last in, first out) and removes it from the stack. The popup shows how many are waiting.
  For each project it opens the page, runs **Write bid**, and if that succeeds clicks **Bid**: it ticks SEALED when that is on in the popup and the project has it, otherwise it just places the bid.
  Each step waits a random 2–5 s (set this in *Bot settings*). Every result goes to Telegram: `✅ Bid placed …`, `🚫 Can't bid …` (no bid form: already bid, project closed, or not allowed), `⏭️ Skipped by AI …` (the BID chat chose not to bid: no code box in its reply) or `❌ Bid failed … reason`.
  The toolbar icon shows **ON** while the bot runs.
- **Message alerts (MMS)**: new messages in your chats go to Telegram with the project title, the client's username and the message. The message itself is in `code` style, so one tap copies it.
  Messages from usernames containing "recruiter" are ignored. MMS needs the Telegram bot token and chat ID to be set.
- **Bot log**: what the bot did and any errors over the last hour (older entries are removed automatically). Use **Copy log** to send it for troubleshooting.

## One relay folder, several people

The code is in `relay/` once. Each person has their own process and a private folder `relay/data/<name>/` (never commit or share it):
`port.txt`, `token.txt` (pairing code), `freelancer-token.txt`, `dashboard.json`, `search-settings.json` and `relay.log`.

## Project search and filters on the relay (B2 1.21.0 and later)

The relay searches for new projects with Freelancer's official API and filters them
by budget, country, currency and skip words. B2 gets only the matching ones, asks the AI for the bid and places it. The live feed described above is now optional:
*Bot settings → Find new projects by*.

- **API key:** `freelancer-token.txt` in `relay/data/<name>/`. Never share or commit it. A changed key is picked up without a restart.
- **Skills:** taken from the *Search page* address in B2 (`projectSkills=…`), or from your profile if it has none.
- **Filters:** edited in the B2 popup (*Bot settings*), applied by the relay. `filters.js` is the same file in `relay/` and `b2-freelancer/`: change both together.
- **Always skipped by the relay**, whatever the B2 settings are (`relay/always-skip.js`): INR projects, fixed budgets under 100 in the project's own currency,
  and dating, illegal, delivery, physical, on-site, local and writing jobs, and work that needs a PE or an engineer's / architect's stamp. It looks at the kind of job, so "food delivery app" or "local SEO" stay in. Restart the relays after changing it.
- **How often:** every 15 seconds, all the time, also while the bot is stopped (bids are only placed while it is started). It uses the settings
  B2 sent last (`search-settings.json`); before that, the skills of the API key's account and the default filters. `SEARCH_EVERY_SEC` changes it. Freelancer allows about 1,000
  project searches per hour per key, shared by both relays and the bid monitor.
- **Check it:** B2 popup → **Check** shows whether project search is ready.

## Relay dashboard

Open `http://<server>:<port>/` (the first part of the pairing code) and log in. It shows whether the extensions are connected,
the project search, recent bids and projects, and the pairing code and Telegram token.

The name, password and Telegram token are in `dashboard.json` in `relay/data/<name>/`. Changes need no restart. Never share or commit that file.
The connection is plain http, so don't log in from public Wi-Fi.

## Troubleshooting

- **Chrome reopened by itself after you closed it:** Chrome usually keeps running in the background after its last window closes. B1 and B2 now do nothing while no window is open, and the bot is always **off** after Chrome starts, until you press **Start**.
  To stop Chrome running in the background at all: `chrome://settings/system` → turn off *Continue running background apps when Google Chrome is closed*.

- **Nothing appears on `chrome://extensions` after Load unpacked:** Chrome was started with `--disable-extensions`. Check `chrome://version` → Command Line, then restart Chrome without that flag.
- **The B2 status bubble shows an error:** click B2's icon, then **Check**. It tells you which part is missing: B1 off or not installed, not logged in to claude.ai, or no chat named BID.
- **Buttons missing on a Freelancer page:** refresh the page after installing or reloading the extensions. Regional sites such as freelancer.in and freelancer.co.uk are supported.

## Notes

- B1 sends Claude's whole last reply, with each code box wrapped in ``` so B2 can find the bid. If there is no code box, B2 uses everything after the Profile line.
- The status bubble lists what was filled, and anything that was skipped or not found.
- claude.ai and freelancer.com change their HTML sometimes. The selectors are at the top of `b2-freelancer/content.js`, `b1-ai/content-claude.js` and `b1-ai/content-chatgpt.js`
  (`findInput`, `findSendButton`, `assistantMessages`, `findBidTextarea`, `projectDetailsContainer`)
  and include fallbacks.
- After you reload an extension, refresh any freelancer.com / claude.ai tabs that were already open.

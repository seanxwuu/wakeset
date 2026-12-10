# WakeSet

Build your own weekly workout routine and tick it off as you train.

A routine is days, each day is blocks (warm-up, supersets, circuits), each block is exercises with sets, a suggested weight, a one-line form cue and a "Watch demo" link that searches YouTube for the move. Every part of it can be changed, by hand or by asking Spotter, the assistant.

## Run it

```bash
npm install
npm run dev        # http://localhost:3200
npm run typecheck
npm run build
npm run smoke      # accounts, isolation, saving; needs a fresh build first
```

With nothing configured it runs: each visitor gets a private routine tied to a cookie, and Spotter is off until a key is connected. A person connects their own model on the Spotter page (a Claude API key, or the address and token of another provider such as a self-hosted model); setting `ANTHROPIC_API_KEY` on the server instead switches him on for everyone. Settings are in `.env.example`.

## Pages

| Page | What it is for |
|---|---|
| Week | The board. One tab per training day with a progress bar. Tap an exercise to cross it out, log the weight used, open "How to" for the cue and demo link. "Start next week" clears the ticks, keeps the weights, and asks how the new week should differ: mix it up (one move per superset traded for a similar one), repeat, or have Spotter write it. |
| Build | The editor. Add, reorder, duplicate and delete days, blocks and exercises. "Add exercise" opens the library (about 95 moves, filtered by muscle group and equipment) or takes a name you type. |
| Calorie | What you eat through the week, and how much to eat to lose fat. Enter age, height and weight once; the top of the page then shows maintenance, the largest deficit worth running, what to eat, and a target weight (suggested from the profile, changeable by you or by Spotter). Log food by typing, pasting a list or taking a photo, and Spotter works out the calories; or add a food and its calories by hand. Workout calories ticked off on the Week page count toward the day. |
| Spotter | The assistant. Say what you want ("4 days, dumbbells only, 30 minutes") and he writes or changes the routine. He is also on every page: the button in the corner opens him in a panel on the right, docked beside the board on a wide screen. He knows which day is open and the weights you logged. The page is laid out like Conductor and Operator: one card with the title, the model tag, the conversation and the box to write in, and a History card of earlier conversations (kept in the browser). The model tag opens the API key: connect, replace or remove it. |
| Account | Make an account to keep the routine and open it on other devices. Choose the theme (system, light, dark). Export or import a routine file. Erase everything. |

A first visit offers starter routines: the home 5-day Upper / Lower / Core plan, a 3-day gym plan, a no-equipment plan, or a blank week.

## How it fits together

- **A feature is three things**, as in Overture and Conduit: a `lib/x.ts` module that reads and writes store documents, some `case` lines in `app/api/[...path]/route.ts`, and a page under `app/`.
- **`lib/types.ts`** is the shape of a routine (zod), shared by the browser, the API and Spotter's tools.
- **`lib/store.ts`** is one SQLite file of JSON documents, each belonging to an owner. The owner always comes from the signed cookie.
- **`lib/auth.ts`**: every visitor has an id in a signed cookie. Making an account attaches an email and password to that id, so what was built as a guest stays.
- **`lib/state.ts`** saves a person's routine, ticks and weights. Each save carries the revision it started from; a save from an out-of-date copy is refused and the browser takes the newer one.
- **`lib/spotter.ts`** runs Claude with three tools (`set_routine`, `set_day`, `remove_day`). The model proposes; the tool schemas check the shape and code does the writing. A person's own key (connected on the Spotter page) is checked with Anthropic, encrypted with AES-256-GCM under a key derived from the server secret (`lib/secrets.ts`), and never sent back to the browser, only its last four characters. Without one, the site's key is used if set, with messages capped per person and per site per day.
- **`lib/nutrition.ts`** is the calorie arithmetic: maintenance from the Mifflin-St Jeor formula, the deficit (the smallest of 1% of body weight a week, a quarter of maintenance, 1,000 kcal, and whatever keeps eating above a floor of 1,500 for men or 1,200 for women), the suggested target weight, and what each exercise burns from the session's length and the kind of block it is in. Profiles are for adults only, and no target below the healthy range for the height is accepted. Spotter has tools to log and remove food, save the profile and set the target; a photo is sent with one message and not stored.
- **`lib/jobs.ts`** runs the assistant's work in the background. A message is checked, then answered as a job on the server; the page only asks how the job is going, so the answer arrives whether the person stays, moves to another page, reloads, or closes the site and comes back. A job can be stopped, and one cut off by a server restart is reported as failed. A message sent while another is still being answered waits in line behind it and is given the earlier answer when its turn comes, so follow-ups can be typed ahead; the line lives on the server and carries on with the site closed. "Steer now" breaks off the answer in progress, and anything waiting behind it, and sends the new message at once. Food logs line up the same way. Answers are read from the model as they are written (streaming from Claude, and server-sent events from an OpenAI-style provider, with a plain request as the fallback for a server that cannot stream with tools); a running job reports its text so far, and the page types it out, carrying on from the same place when the finished answer arrives. Thinking a model writes out loud inside `<think>` tags is left out.
- **`lib/push.ts`** and **`public/sw.js`** are notifications. When a job finishes and no page on screen has picked up the result within a few seconds, the server sends a Web Push message and the service worker shows it; tapping it opens the right page. Each browser is switched on separately under Account. The signing keys are made on first use and kept in the database. A browser's push address is only used if it belongs to a known push service, so it cannot be used to make the server call arbitrary addresses. An iPhone shows a site's notifications only after the site is added to the home screen, which `app/manifest.ts` allows.
- **`lib/vary.ts`** is "mix it up": the lists of moves that can stand in for each other, and the trade of one per working block.
- **Other providers.** Besides Claude, Spotter runs on any provider with an OpenAI-style chat completions API: the person gives a name, the server address and a token (and optionally a model; otherwise the first one the server lists is used). The same three tools are offered as function calls and their input is checked against the same schemas. A model that rejects tool definitions can still answer questions but cannot change the routine. A second model on the same server can be named as the model for photos: messages with photos go to it, with a five-minute wait and a cap on its answer for machines that load one model at a time. If that model cannot call tools, it describes the photos and the main model logs from the description. Model names can be changed from the connection card without entering the token again. Addresses people type in go through `lib/safe-fetch.ts`: they must resolve to public addresses and redirects are refused, so nobody can point the site at its own network. It checks before connecting and does not pin the address, so a DNS answer that changes in between is not covered. Set `WAKESET_ALLOW_PRIVATE_URLS=1` only if the site's owner runs a model on the same machine or private network.
- **`lib/library.ts`** and **`lib/templates.ts`** are the exercise library and starter routines. Add to them freely.
- **`components/Rope.tsx`** is the thinking animation: a pair of battle ropes with waves running down them.
- **`components/board.tsx`** holds the browser's copy and saves changes a moment after they are made.

## What has and has not been tested

Typecheck, the production build and `npm run smoke` pass. The Week, Build and Account pages have been used in a browser at desktop and phone widths, in light and dark. Connecting a key is tested against stand-ins (one for Anthropic, one for a self-hosted OpenAI-style model that makes a tool call), not the real services. No real Odysseus AI server has been connected. The Calorie page is tested the same way: the arithmetic and the logging are real, but the calorie estimates in the tests come from the stand-in, so how well a real model reads a food photo is untested. Background jobs are tested end to end in a browser; delivery of a notification to a real phone is not, because that needs a real push service and device. Spotter himself has not been run against the real API: no key was available where this was built, so his prompt and tools are untested with a model.

## Not built yet

- Password reset (it needs outgoing email). Until then a forgotten password cannot be recovered.
- Clearing out guests who never come back.
- A history of past weeks. Logged weights carry over; nothing else is kept, and a mixed week replaces the one before it.

## Deploy

Written for a small Linux VM (Debian 12, 1 GB of memory is enough) with ports 80 and 443 open. Docker runs the app and Caddy, which gets and renews the HTTPS certificate. It needs a persistent disk, so it will not keep data on a serverless host such as Vercel.

1. Create a name at duckdns.org (say `wakeset`) and copy your token from the top of that page.
2. On the VM:

```bash
sudo apt-get update && sudo apt-get install -y git
```

```bash
git clone https://github.com/seanxwuu/wakeset.git && cd wakeset
```

```bash
sudo SITE_ADDRESS=wakeset.duckdns.org DUCKDNS_TOKEN=your-token bash deploy/setup-vm.sh
```

The script adds swap, installs Docker, points the DuckDNS name at the machine (and keeps it pointed there every five minutes), writes `deploy/.env` with a generated secret, builds and starts the site, and schedules a nightly backup. The first build takes 5 to 15 minutes. With a fixed public address you can leave `DUCKDNS_TOKEN` out and set the address on duckdns.org by hand.

| To | Run |
|---|---|
| Switch Spotter on | Each person: connect a Claude API key on the Spotter page. For everyone at the site's expense: put the key in `deploy/.env` as `ANTHROPIC_API_KEY=...`, then `cd deploy && sudo docker compose up -d` |
| Update to the latest code | `sudo bash deploy/update.sh` |
| Back up now | `sudo bash deploy/backup.sh` (also runs nightly, newest 14 kept) |
| List or restore backups | `sudo bash deploy/restore.sh`, then `sudo bash deploy/restore.sh latest` |

Backups sit on the same disk as the database. They cover a bad update or a mistake, not a lost disk; for that, turn on scheduled disk snapshots in the cloud console.

**Fast updates.** Every merge builds the app on GitHub (`.github/workflows/image.yml`) so the server can download it in about a minute instead of building it. For the server to be allowed to download it, make the package public once: on GitHub, open the repo's Packages, choose `wakeset`, Package settings, Change visibility, Public. Until then `update.sh` falls back to building on the server, which works but is slow.

The deploy scripts have been checked for syntax and the backup and restore tool has been run against a real database, but the Docker build and `setup-vm.sh` have not been run on a VM yet.

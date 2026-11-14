# Manulife Training Suite

Two surfaces on one local server, built for Toàn's MIT classes at VP Đà Nẵng:

1. **Live quiz** (`/`): the Kahoot-style class session with PIN, QR, players,
   countdown, leaderboard, podium.
2. **MIT self-study** (`/learn`): 164 questions from the three MIT decks,
   mock exams, topic practice, review with explanations, progress.
3. **Trainer dashboard** (`/dashboard`): class results, per-topic averages,
   hardest questions, learner bests, CSV export.

Everything runs from this folder. No subscription, no per-player limit, no
third party holding the content.

## Run it

```powershell
powershell -File "C:\Users\Laptop K1\Documents\ManulifeQuiz\_serve_quiz.ps1"
```

1. It starts `node server.js` on :8002 and a cloudflared quick tunnel.
2. Read the tunnel URL it prints (also in `%TEMP%\cf_tunnel8002.err`).
3. Live quiz: open the URL and press "Tạo phiên mới", show the PIN + QR.
4. Self-study: open `<URL>/learn` on a phone, enter a name, pick an exam.
5. Trainer: open `<URL>/dashboard` after the class.

Same Wi-Fi alternative (no tunnel, much faster): `http://<pc-ip>:8002/learn`
for the class, `http://<pc-ip>:8002/` for the live quiz. Tell the room to use
the same Wi-Fi.

Stop: close the `node` process and `taskkill /IM cloudflared.exe /F` (only the
one targeting 8002; the dash tunnel on 8873 must stay).

## The learning platform

- **Question bank:** 164 items, 57 for Buổi 1, 52 for Buổi 2, 55 for Buổi 3,
  across 14 topics. Every item has four options, one correct answer, an
  explanation and a slide reference (`Buổi 2 · slide 43`).
- **Mock exams:** Đề Buổi 1/2/3 (25 câu, 20 phút) and Đề tổng hợp (40 câu,
  35 phút). Pass mark 80%, configurable. Each attempt draws a fresh random
  subset by topic; retakes are different.
- **Practice:** 10-question rounds by topic, instant feedback with the
  explanation and source slide. Previously missed questions resurface first.
- **Progress:** per-topic mastery, attempt history, weak-topic bars. Stored in
  `localStorage`; the server also records every submitted attempt so the
  trainer dashboard can aggregate the class.
- **Review:** after an exam, every question with your pick, the correct answer,
  the explanation and the slide. "Làm lại câu sai" turns the misses into a
  practice round.
- **Bank browser:** search and filter all questions with answers, for study or
  for preparing a class.

### Phone UI

- Bottom tab bar with five destinations (Học, Luyện, Thi, Tiến độ, Tra cứu),
  visible at 640px and below and hidden during an exam or practice round.
- Home uses three large quick actions, a swipeable exam carousel and 44px tap
  targets; the desktop layout is unchanged.
- The exam gets a fixed bottom answer bar and a bottom-sheet question map, so
  the thumb reaches everything without scrolling to the top.
- iOS home-screen icon opens without browser chrome (`apple-mobile-web-app-capable`);
  Android adds a home-screen shortcut.

No accounts. A learner types a name; the same name on the same device keeps
progress. Server analytics are keyed by that typed name.

## Question bank workflow

Source files live in `bank/src/buoi1.json`, `buoi2.json`, `buoi3.json`.
The schema is in `bank/SCHEMA.md`.

```bash
python bank/build_bank.py     # validate, shuffle option order, write bank.json
python bank/_build_learn.py   # embed the bank into learn.html; build dashboard.html
```

`build_bank.py` fails on: missing fields, wrong option count, duplicate ids or
options, bad slide references, em-dash, banned words, explanations under 20
characters. It warns on near-duplicate questions and weak grounding (the
correct answer's terms not appearing on the cited slide). Read
`bank/build_report.json` after a build.

The builder also shuffles the four options per item with a seed derived from
the id, so authoring can keep the correct answer first without producing an
answer-position bias.

Rebuild both files after any bank edit. `learn.html` embeds the bank, so it is
self-contained and works from `file://` as well as from the server.

## Tests

```bash
node _verify_quiz.cjs   # 40 static checks: syntax, brand, typography floors, no leaks
node test_quiz.cjs      # 41 live-quiz checks: host + 2 players, scoring, podium, EN
node test_learn.cjs     # 73 platform checks: exam, resume, submit, review, practice, phone shell
node _audit_learn.cjs   # layout audit: overflow, tiny type, header height, dashboard
```

Current status: 40/40, 41/41, 73/73, no layout defects at 360/390/1280.

Test environment note: on this machine a Chrome instance with **2 or more pages**
wedges CDP (the first `Runtime.callFunctionOn` never returns and the suite hangs).
`test_quiz.cjs` therefore launches ONE browser per page; `_probe3.cjs` is the
bisect that proved it and `_probe4.cjs` the workaround proof. If a future suite
hangs right after `page.goto` on a multi-page setup, that is why.

## Data and publishing boundary

- `data/attempts.jsonl` holds learner names, scores and per-question answers.
  It stays on this machine, is ignored by git, and is never served to the
  learner page (only aggregated through `/api/stats` and `/api/attempts`).
- **The git repo is public.** Do not commit `bank/src/`, `bank.json`,
  `learn.html`, `dashboard.html` or `data/`: the bank is derived from internal
  Manulife training decks and must not be published. All of them are in
  `.gitignore`. Keep a private backup of `bank/src/`.
- `/dashboard` and `/api/attempts` have no login. Share the LAN or tunnel URL
  with the class only while the session is running.
- The Manulife logo and JH Sans are company brand assets. Treat all output as
  internal material, not official Manulife content.

## Files

- `index.html` live quiz UI (host + player + landing, single file, no CDN).
- `server.js` quiz state machine + SSE/long-poll push + QR + attempt API.
- `questions.json` live-quiz content (separate from the MIT bank).
- `learn.html` generated self-study app, bank embedded.
- `dashboard.html` generated trainer dashboard.
- `bank/` schema, builder, templates, source bank, build report.
- `_verify_quiz.cjs`, `test_quiz.cjs`, `test_learn.cjs`, `_audit_learn.cjs`.
- `_embed_fonts.cjs` re-embeds the JH Sans subsets (idempotent).
- `_serve_quiz.ps1` server + tunnel launcher.

## Known limits

- Progress is per device; there is no cross-device account.
- The dashboard aggregates only attempts submitted to this server. A learner
  who opens `learn.html` from a file or a different host will not appear.
- Only 7 of 164 items are level-3 scenarios. Add more to `bank/src/` when the
  bank is next revised.
- The live quiz still reads `questions.json`, not the MIT bank. Wiring host
  selection by buổi from the bank is the next integration step.

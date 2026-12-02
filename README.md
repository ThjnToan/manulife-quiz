# Manulife Training Suite

Two surfaces on one local server, built for Toàn's MIT classes at VP Đà Nẵng:

1. **MIT self-study** (`/`, the home app): 1,518 questions, of which 1,354 are
   official (554 from the CÂU HỎI slide decks plus 800 from the 20 đề ôn tập
   tháng 12/2024). Mock exams, practice by buổi and by topic on the official
   questions, review with explanations, progress.
2. **Live class quiz** (`/quiz`): Kahoot-style session with PIN, QR, players,
   countdown, leaderboard, podium. Reached from the study app as a feature.
3. **Trainer dashboard** (`/dashboard`): class results, per-topic averages,
   hardest questions, learner bests, CSV export.

Everything runs from this folder. No subscription, no per-player limit, no
third party holding the content.

## Run it

```powershell
powershell -File "C:\Users\Laptop K1\Documents\ManulifeQuiz\_serve_quiz.ps1"
```

1. It starts `supervise.js`, which keeps `server.js` on :8002 alive, and a
   cloudflared quick tunnel. The supervisor log is `logs/server.log`.
2. Read the tunnel URL it prints (also in `%TEMP%\cf_tunnel8002.err`).
3. Study app: open the URL on a phone, enter a name, pick an exam or practice.
4. Live quiz: open `<URL>/quiz` on the host machine and press "Tạo phiên mới"; players join with the PIN or the QR, which points at `<URL>/quiz?pin=...`.
5. Trainer: open `<URL>/dashboard` after the class.

Same Wi-Fi alternative (no tunnel, much faster): `http://<pc-ip>:8002/` for the
study app, `http://<pc-ip>:8002/quiz` for the live quiz. Tell the room to use the
same Wi-Fi. `/learn` still serves the study app for links shared before the swap.

Stop the class stack with `taskkill /PID <supervisor pid> /T /F` (the launcher
prints the supervisor pid) and stop only the cloudflared process for 8002. Do
not run `taskkill /IM cloudflared.exe /F`: the dash tunnel on 8873 must stay.

## The learning platform

- **Question bank:** 1,518 items. 1,354 are official: 554 questions copied from
  the `*_CÂU HỎI*.pptx` slide decks (`bank/src/deck/`, id `kNN-NNN`, text exactly
  as the slide) and 800 from the 20 đề ôn tập (`bank/src/de`, id `dNN-NN`). The
  remaining 164 are authored items (`bN-NNN`) used only as a fallback.
- **Keys on the slide questions:** every slide carries one highlighted band over
  the correct option. `bank/keys_from_highlight.py` reads it (shape geometry from
  the pptx, option boundaries from the PDF render) and all 554 questions now have
  a key: 251 agree with the 20 đề, 285 come from the slide band alone, 18 have
  only the đề key, and 16 disagree (the đề key is kept, the band alternative is
  stored as `conflict` for review). The explanation line states which source was
  used.
- **Practice by buổi and by topic.** `#/luyen-buoi/N` runs a ten-question round
  across the whole buổi; a topic round is ten questions from that topic. Both
  draw official `k` and `d` items first and only fall back to authored `b` items
  when a pool is shorter than six.
- **Mock exams:** Đề Buổi 1/2/3 (25 câu, 20 phút) and Đề tổng hợp (40 câu,
  35 phút). Pass mark 80%, configurable. Each attempt draws a fresh random
  subset by topic; retakes are different.
- **Đề tham khảo:** 20 fixed papers (`bank/src/de/de01..de20.json`, 40 câu mỗi
  đề, 45 to 60 phút theo form gốc). A fixed paper always serves its own 40
  questions in shuffled order, never a random mix.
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

## Stability at 20+ learners

The server was load-tested with 30 simultaneous learners, above the 20 target:

| Burst | Result |
|---|---|
| 30 phones loading `/learn` at once | all 200, p95 64ms |
| 30 mock exams submitted at once | all 200, p95 18ms, all 30 logged |
| 30 players joining one live quiz | all 200, p95 7ms |
| 30 SSE streams open | 30/30 |
| 30 players answering 8 questions | every answer 200, p95 31ms |
| 8 malformed requests | rejected, server stays healthy |

Why it holds:

- Attempts are cached in memory and appended through one write stream. A
  dashboard poll never scans the log, and a submit burst never blocks the event
  loop on `appendFileSync`.
- `learn.html`, `dashboard.html`, `index.html` and `bank.json` are cached by
  mtime, so 30 phones do not read the same 250KB file from disk 30 times.
- Request handling is wrapped; malformed input returns an error instead of
  taking the process down. Uncaught errors are logged.
- `supervise.js` restarts `server.js` within about a second if it ever exits.
  Kill-tested: the port came back on a new PID.
- `MAX_PLAYERS` is 100, five times the target.

### Through the public tunnel (20 learners)

The tunnel was tested separately with 20 learners. Gzip cuts `learn.html` from
258KB to 105KB per phone, which matters on this upstream link:

| Burst through the tunnel | Result |
|---|---|
| 20 phones loading `/learn` at once | all 200, p95 2.95s, 2.1MB total |
| 20 simultaneous quiz joins | all 200, p95 193ms |
| 20 SSE streams open | 20/20 |
| 20 players answering 3 questions | every answer 200, p95 457ms |
| 20 exam submissions | all 200, p95 120ms |

The first page load is bandwidth-bound at about 3s for 20 phones; after that,
quiz actions are under half a second. That is usable when the class is outside
the Wi-Fi. On site, the LAN is still faster and does not depend on the internet.

For a class, use the LAN address (`http://<pc-ip>:8002`).

## Question bank workflow

Source files live in `bank/src/buoi1.json`, `buoi2.json`, `buoi3.json`.
The schema is in `bank/SCHEMA.md`.

```bash
python bank/build_bank.py     # validate, shuffle option order, write bank.json
python bank/import_forms.py   # scrape-derived 20 đề -> bank/src/de (run once)
python bank/import_decks.py   # CÂU HỎI slide questions + verified keys -> bank/src/deck
python bank/build_bank.py     # validate, shuffle options, plan papers -> bank.json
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
node test_learn.cjs     # 75 platform checks: exam, resume, submit, review, practice, phone shell
node test_load.cjs      # 20 load checks: 30 assets, 30 submits, 30 joins, 30 streams
node test_tunnel.cjs    # 15 checks: 20 learners through the public tunnel
node test_supervise.cjs # 5 checks: kill the child, supervisor brings it back
node _audit_learn.cjs   # layout audit: overflow, tiny type, header height, dashboard
```

Current status: 40/40, 41/41, 73/73, 20/20 load, 15/15 tunnel, 5/5 supervisor,
no layout defects at 360/390/1280.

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
- `_verify_quiz.cjs`, `test_quiz.cjs`, `test_learn.cjs`, `test_load.cjs`,
  `test_tunnel.cjs`, `test_supervise.cjs`, `_audit_learn.cjs`.
- `supervise.js` keeps the server alive and writes `logs/server.log`.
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

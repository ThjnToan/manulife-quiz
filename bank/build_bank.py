#!/usr/bin/env python3
"""Build bank.json from bank/src/*.json.

Validates every item, flags duplicates and weak grounding, allocates an exam
plan per paper, and writes the single file the app and the server read.

Usage:  python bank/build_bank.py
"""
import argparse
import json
import random
import os
import re
import sys
import unicodedata
from difflib import SequenceMatcher

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, "src")
OUT = os.path.join(os.path.dirname(ROOT), "bank.json")
REPORT = os.path.join(ROOT, "build_report.json")
EXTRACT = os.path.join(os.environ.get("LOCALAPPDATA", ""), "hermes", "cache", "scratch", "mit_extract")

TOPICS = {
    "gioi-thieu-cong-ty": ("Giới thiệu Manulife", 1),
    "lo-trinh-nghe-nghiep": ("Lộ trình nghề nghiệp", 1),
    "rui-ro": ("Rủi ro và quản lý rủi ro", 1),
    "bao-hiem-co-ban": ("Kiến thức cơ bản về bảo hiểm", 1),
    "thuat-ngu": ("Thuật ngữ bảo hiểm", 1),
    "nguyen-tac": ("Tám nguyên tắc bảo hiểm", 1),
    "phan-loai-bh": ("Phân loại bảo hiểm", 2),
    "bhnt-san-pham": ("Sản phẩm bảo hiểm nhân thọ", 2),
    "bhsk": ("Bảo hiểm sức khỏe", 2),
    "dieu-khoan-hd": ("Điều khoản hợp đồng", 2),
    "luat-chung": ("Luật KDBH: quy định chung", 3),
    "hop-dong-bh": ("Hợp đồng bảo hiểm", 3),
    "bhnt-suc-khoe-luat": ("Nhân thọ và sức khỏe theo luật", 3),
    "doanh-nghiep-bh": ("Doanh nghiệp bảo hiểm", 3),
}

EXAMS = [
    {
        "id": "b1", "title": "Đề Buổi 1", "sub": "Giới thiệu, rủi ro, thuật ngữ, nguyên tắc",
        "bai": 1, "minutes": 20, "count": 25, "pass": 80,
        "weights": {"rui-ro": 6, "nguyen-tac": 6, "thuat-ngu": 5, "bao-hiem-co-ban": 4,
                    "gioi-thieu-cong-ty": 2, "lo-trinh-nghe-nghiep": 2},
    },
    {
        "id": "b2", "title": "Đề Buổi 2", "sub": "Phân loại, sản phẩm nhân thọ, sức khỏe, điều khoản",
        "bai": 2, "minutes": 20, "count": 25, "pass": 80,
        "weights": {"bhnt-san-pham": 9, "dieu-khoan-hd": 7, "phan-loai-bh": 5, "bhsk": 4},
    },
    {
        "id": "b3", "title": "Đề Buổi 3", "sub": "Luật kinh doanh bảo hiểm và doanh nghiệp bảo hiểm",
        "bai": 3, "minutes": 20, "count": 25, "pass": 80,
        "weights": {"hop-dong-bh": 8, "doanh-nghiep-bh": 6, "bhnt-suc-khoe-luat": 6, "luat-chung": 5},
    },
    {
        "id": "all", "title": "Đề tổng hợp", "sub": "Cả ba buổi, dạng đề thi cuối khoá",
        "bai": 0, "minutes": 35, "count": 40, "pass": 80, "weights": None,
    },
]

BAD_WORDS = ["game", "trò chơi", " AI ", "chatbot"]
EM_DASH = "\u2014"


def norm(s):
    s = unicodedata.normalize("NFD", s.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def load_slides():
    out = {}
    for bai in (1, 2, 3):
        p = os.path.join(EXTRACT, "buoi%d.json" % bai)
        if not os.path.exists(p):
            continue
        d = json.load(open(p, encoding="utf-8"))
        out[bai] = {s["n"]: " ".join(s["text"]) + " " + (s.get("notes") or "") for s in d["slides"]}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=SRC, help="folder holding buoi1.json, buoi2.json, buoi3.json")
    ap.add_argument("--out", default=OUT, help="output bank.json path")
    ap.add_argument("--report", default=REPORT, help="output report path")
    ap.add_argument("--allow-missing", action="store_true", help="treat a missing buổi file as a warning")
    args = ap.parse_args()

    slides = load_slides()
    errors, warnings = [], []
    items, seen_ids = [], set()

    for bai in (1, 2, 3):
        p = os.path.join(args.src, "buoi%d.json" % bai)
        if not os.path.exists(p):
            msg = "missing source file: %s" % p
            (warnings if args.allow_missing else errors).append(msg)
            continue
        try:
            data = json.load(open(p, encoding="utf-8"))
        except Exception as e:
            errors.append("%s: JSON parse error: %s" % (p, e))
            continue
        if not isinstance(data, list):
            errors.append("%s: expected a JSON array" % p)
            continue
        for i, it in enumerate(data):
            where = "%s[%d]" % (os.path.basename(p), i)
            if not isinstance(it, dict):
                errors.append(where + ": not an object")
                continue
            qid = it.get("id")
            if not isinstance(qid, str) or not re.fullmatch(r"b[123]-\d{3}", qid):
                errors.append(where + ": bad id %r" % qid)
                continue
            if qid in seen_ids:
                errors.append(where + ": duplicate id " + qid)
                continue
            seen_ids.add(qid)
            if it.get("bai") != bai:
                errors.append(where + ": bai must be %d" % bai)
            topic = it.get("topic")
            if topic not in TOPICS or TOPICS[topic][1] != bai:
                errors.append(where + ": topic %r not valid for buổi %d" % (topic, bai))
            if it.get("level") not in (1, 2, 3):
                errors.append(where + ": level must be 1..3")
            q = (it.get("q") or "").strip()
            if len(q) < 12:
                errors.append(where + ": question too short")
            a = it.get("a")
            if not isinstance(a, list) or len(a) != 4 or not all(isinstance(x, str) and x.strip() for x in a):
                errors.append(where + ": need exactly 4 non-empty options")
                a = a if isinstance(a, list) else []
            if len({norm(x) for x in a if isinstance(x, str)}) != len([x for x in a if isinstance(x, str)]):
                errors.append(where + ": duplicate options")
            correct = it.get("correct")
            if not isinstance(correct, int) or not (0 <= correct <= 3):
                errors.append(where + ": correct must be 0..3")
            explain = (it.get("explain") or "").strip()
            if len(explain) < 20:
                errors.append(where + ": explanation too short")
            src = (it.get("src") or "").strip()
            m = re.fullmatch(r"Buổi ([123]) · slide (\d+)", src)
            if not m:
                errors.append(where + ": src must look like 'Buổi 1 · slide 39'")
            else:
                sbai, sno = int(m.group(1)), int(m.group(2))
                if sbai != bai:
                    errors.append(where + ": src buổi does not match")
                if slides.get(bai) and sno not in slides[bai]:
                    errors.append(where + ": src slide %d does not exist" % sno)
            blob = " ".join([q, explain, " ".join(a if isinstance(a, list) else [])])
            if EM_DASH in blob:
                errors.append(where + ": contains em-dash U+2014")
            low = " " + blob.lower() + " "
            for w in BAD_WORDS:
                if w in low:
                    errors.append(where + ": contains banned word %r" % w)
            # grounding: share of content tokens of question + correct option found in the cited slide
            score = None
            if m and slides.get(bai):
                slide_text = norm(slides[bai].get(int(m.group(2)), ""))
                src_tokens = [t for t in norm(q + " " + (a[correct] if len(a) == 4 else "")).split() if len(t) > 2]
                if src_tokens:
                    hit = sum(1 for t in src_tokens if t in slide_text)
                    score = round(hit / len(src_tokens), 2)
                    if score < 0.45:
                        warnings.append(where + " %s: weak grounding %.2f" % (qid, score))
            tags = it.get("tags") or []
            if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
                errors.append(where + ": tags must be a list of strings")
                tags = []
            items.append({
                "id": qid, "bai": bai, "topic": topic, "level": it.get("level"),
                "q": q, "a": [x.strip() for x in a], "correct": correct,
                "explain": explain, "src": src, "tags": tags[:3],
                **({"grounding": score} if score is not None else {}),
            })

    # deterministic option shuffle per item: removes answer-position bias while
    # keeping the same bank stable across rebuilds
    for it in items:
        rnd = random.Random(it["id"])
        order = [0, 1, 2, 3]
        rnd.shuffle(order)
        old_correct = it["correct"]
        it["a"] = [it["a"][i] for i in order]
        it["correct"] = order.index(old_correct)

    # near-duplicate questions across the whole bank
    dups = []
    seen = [(it["id"], norm(it["q"])) for it in items]
    for i in range(len(seen)):
        for j in range(i + 1, len(seen)):
            if seen[i][1] and SequenceMatcher(None, seen[i][1], seen[j][1]).ratio() > 0.82:
                dups.append([seen[i][0], seen[j][0]])
    if dups:
        warnings.append("near-duplicate question pairs: %s" % dups[:20])

    if errors:
        print("FAILED with %d error(s):" % len(errors))
        for e in errors[:80]:
            print("  -", e)
        json.dump({"ok": False, "errors": errors, "warnings": warnings},
                  open(args.report, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        return 1

    # exam plans: use weights, cap by availability, redistribute deficits
    by_topic = {}
    for it in items:
        by_topic.setdefault(it["topic"], []).append(it["id"])
    exams = []
    for ex in EXAMS:
        if ex.get("weights"):
            weights = dict(ex["weights"])
        else:
            weights = {t: max(2, round(len(v) / max(1, len(items)) * ex["count"])) for t, v in by_topic.items()}
        if ex["bai"]:
            # A paper for one buổi must never borrow questions from another buổi.
            weights = {t: w for t, w in weights.items() if TOPICS.get(t, (None, 0))[1] == ex["bai"]}
        plan = {}
        remaining = ex["count"]
        for t, want in weights.items():
            take = min(want, len(by_topic.get(t, [])), remaining)
            if take > 0:
                plan[t] = take
                remaining -= take
        # top up deficits from topics of the same paper that still have spare items
        while remaining > 0:
            spare = [(len(by_topic.get(t, [])) - plan.get(t, 0), t) for t in weights]
            spare = [s for s in spare if s[0] > 0]
            if not spare:
                break
            spare.sort(reverse=True)
            t = spare[0][1]
            plan[t] = plan.get(t, 0) + 1
            remaining -= 1
        if remaining:
            warnings.append("exam %s: only %d of %d questions available" % (ex["id"], ex["count"] - remaining, ex["count"]))
        exams.append({k: ex[k] for k in ("id", "title", "sub", "bai", "minutes", "count", "pass")} |
                     {"plan": plan, "actual": sum(plan.values())})

    bank = {
        "version": 1,
        "generated": "2026-11-14",
        "topics": [{"slug": s, "name": n, "bai": b} for s, (n, b) in TOPICS.items()],
        "exams": exams,
        "questions": sorted(items, key=lambda x: x["id"]),
    }
    json.dump(bank, open(args.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    report = {
        "ok": True, "total": len(items),
        "by_bai": {b: sum(1 for i in items if i["bai"] == b) for b in (1, 2, 3)},
        "by_topic": {t: len(v) for t, v in sorted(by_topic.items())},
        "by_level": {l: sum(1 for i in items if i["level"] == l) for l in (1, 2, 3)},
        "exams": {e["id"]: e["plan"] for e in exams},
        "warnings": warnings,
    }
    json.dump(report, open(args.report, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("OK %d questions -> %s" % (len(items), args.out))
    print("  by buổi:", report["by_bai"])
    print("  by level:", report["by_level"])
    for k, v in report["by_topic"].items():
        print("   %-24s %d" % (k, v))
    for e in exams:
        print("  exam %-4s %2d/%2d %s" % (e["id"], e["actual"], e["count"], e["plan"]))
    if warnings:
        print("  %d warning(s), see %s" % (len(warnings), args.report))
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Import the 20 MIT review papers scraped from Microsoft Forms into bank/src/de/.

Input: scratch/forms_key/deNN.json (questions + official key read from the graded
result page, where the correct choice carries aria-label="Correct answer").
Output: bank/src/de/deNN.json, one item per question, schema per bank/SCHEMA.md
plus `de` and `n`. Run build_bank.py afterwards.

Topic assignment: the form questions are matched against the question lines of
the ten MIT CÂU HỎI decks (Jaccard on content tokens, threshold 0.6), which gives
the deck topic; unmatched items fall back to keyword rules, then to de-thi-2024.

Usage: python bank/import_forms.py [--key DIR] [--dry]
"""
import argparse
import json
import os
import re
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DEFAULT_KEY = os.path.join(ROOT, "scratch", "forms_key")
MIT = os.path.expanduser("~/Documents/Manulife/MIT/3. MIT AGENCY 3 ngày")
OUT = os.path.join(HERE, "src", "de")

MINUTES = {6: 60, 7: 45, 8: 60}
DEFAULT_MINUTES = 50

DECKS = [
    ("bao-hiem-co-ban", "[MIT 3 ngày] Buổi 1/1.2. Nguồn gốc, khái niệm, vai trò của BH_CÂU HỎI.pptx"),
    ("thuat-ngu", "[MIT 3 ngày] Buổi 1/2.2. Thuật ngữ BH_CÂU HỎI.pptx"),
    ("nguyen-tac", "[MIT 3 ngày] Buổi 1/3.2. Nguyên tắc BH_CÂU HỎI.pptx"),
    ("phan-loai-bh", "[MIT 3 ngày] Buổi 2/4.2. Phân loại BH_CÂU HỎI.pptx"),
    ("bhnt-san-pham", "[MIT 3 ngày] Buổi 2/5.2. Bảo hiểm nhân thọ_CÂU HỎI.pptx"),
    ("bhsk", "[MIT 3 ngày] Buổi 2/6.2. Bảo hiểm sức khỏe_CÂU HỎI.pptx"),
    ("dieu-khoan-hd", "[MIT 3 ngày] Buổi 2/7.2 Điều khoản HĐBH nhân thọ, sức khỏe_CÂU HỎI.pptx"),
    ("luat-chung", "[MIT 3 ngày] Buổi 3/8.2. Luật KDBH_CÂU HỎI_2026 01.pptx"),
    ("dai-ly-moi-gioi", "[MIT 3 ngày] Buổi 4/9.2. Đại lý BH & Môi giới BH_CÂU HỎI.pptx"),
    ("phan-loai-bh", "[MIT 3 ngày] Buổi 2/10.2. Bảo hiểm phi nhân thọ_CÂU HỎI_2024 05.pptx"),
]

# split the Luật KDBH deck into the four law topics by keyword
LAW_SPLIT = [
    ("hop-dong-bh", r"hop dong|vo hieu|loai tru|chuyen giao|tranh chap|chi tra|giao ket"),
    ("doanh-nghiep-bh", r"doanh nghiep|von dieu le|du phong|ky quy|chi nhanh|van phong dai dien|thue ngoai|tai bao hiem|nhuong tai"),
    ("bhnt-suc-khoe-luat", r"ben mua|nguoi duoc bao hiem|nguoi thu huong|tuoi|dong phi|nhan tho|suc khoe"),
]

FALLBACK_RULES = [
    ("dai-ly-moi-gioi", r"dai ly bao hiem|moi gioi|chung chi dai ly|hoa hong"),
    ("bhnt-san-pham", r"tu ky|sinh ky|hon hop|tron doi|nien kim|huu tri|lien ket|gia tri tai khoan|phi ban dau|bao tuc"),
    ("bhsk", r"suc khoe|tai nan|chi phi y te|thuong tat|nam vien|phau thuat|benh hiem ngheo|liet"),
    ("dieu-khoan-hd", r"ngay hieu luc|thoi gian can nhac|thoi gian cho|tuoi bao hiem|ngay ky niem|benh co san|thoi han hop dong"),
    ("doanh-nghiep-bh", r"doanh nghiep bao hiem|von dieu le|du phong nghiep vu|ky quy|chi nhanh"),
    ("hop-dong-bh", r"hop dong bao hiem|vo hieu|loai tru trach nhiem|tranh chap"),
    ("phan-loai-bh", r"phan loai|bat buoc|tu nguyen|phi nhan tho|dong bao hiem|bao hiem trung"),
    ("thuat-ngu", r"gia tri hoan lai|mien thuong|so tien bao hiem"),
    ("nguyen-tac", r"nguyen tac|the quyen|mien truy xet|trung thuc|quyen loi co the bao hiem"),
    ("rui-ro", r"rui ro|ton that|bien co"),
]
FALLBACK = "de-thi-2024"
HEADER_RE = re.compile(r"^(họ|ho|ma so|mã số)", re.I)


def norm(s):
    s = unicodedata.normalize("NFD", s.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def tokens(s):
    return {t for t in norm(s).split() if len(t) > 2}


def law_split(qnorm):
    for slug, pat in LAW_SPLIT:
        if re.search(pat, qnorm):
            return slug
    return "luat-chung"


def load_deck_questions():
    try:
        from pptx import Presentation
    except ImportError:
        print("python-pptx not available, falling back to keyword topics")
        return []
    out = []
    for topic, rel in DECKS:
        path = os.path.join(MIT, rel)
        if not os.path.exists(path):
            print("deck missing:", rel)
            continue
        prs = Presentation(path)
        for i in range(len(prs.slides._sldIdLst)):
            lines = []
            for sh in prs.slides[i].shapes:
                if sh.has_text_frame:
                    for para in sh.text_frame.paragraphs:
                        t = "".join(r.text for r in para.runs).strip()
                        if t:
                            lines.append(t)
            if not lines:
                continue
            cand = [l for l in lines if re.match(r"^\d+[\.\)]", l)]
            qtext = cand[0] if cand else lines[0]
            out.append((topic, tokens(qtext)))
    return out


def assign_topic(q, deck_qs):
    qt = tokens(q)
    best, score = None, 0.0
    for topic, dt in deck_qs:
        if not dt or not qt:
            continue
        j = len(qt & dt) / len(qt | dt)
        if j > score:
            score, best = j, topic
    if score >= 0.6 and best:
        if best == "luat-chung":
            return law_split(norm(q))
        return best
    n = norm(q)
    for slug, pat in FALLBACK_RULES:
        if re.search(pat, n):
            return slug
    return FALLBACK


def clean(text):
    text = text.replace("\u00a0", " ").replace("\u2014", "-").replace("\u2013", "-")
    return re.sub(r"\s+", " ", text).strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--key", default=DEFAULT_KEY)
    ap.add_argument("--dry", action="store_true")
    args = ap.parse_args()

    os.makedirs(OUT, exist_ok=True)
    files = sorted(f for f in os.listdir(args.key) if re.fullmatch(r"de\d{2}\.json", f))
    if len(files) != 20:
        print("expected 20 files, found %d" % len(files))
        return 1

    deck_qs = load_deck_questions()
    print("deck questions loaded:", len(deck_qs))

    total, report, topics = 0, [], {}
    for f in files:
        src = json.load(open(os.path.join(args.key, f), encoding="utf-8"))
        de = src["de"]
        items = [x for x in src["items"] if not HEADER_RE.match(clean(x["q"]))]
        out = []
        for idx, it in enumerate(items, 1):
            correct = [i for i, c in enumerate(it["choices"]) if c["correct"]]
            if len(correct) != 1:
                print("Đề %d câu %s: %d correct choices" % (de, it["n"], len(correct)))
                return 1
            q = clean(it["q"])
            a = [clean(c["v"]) for c in it["choices"]]
            if len(a) < 2 or any(not x for x in a):
                print("Đề %d câu %s: bad options" % (de, it["n"]))
                return 1
            topic = assign_topic(q, deck_qs)
            topics[topic] = topics.get(topic, 0) + 1
            out.append({
                "id": "d%02d-%02d" % (de, idx),
                "de": de,
                "n": idx,
                "topic": topic,
                "level": 2,
                "q": q,
                "a": a,
                "correct": correct[0],
                "explain": "Đáp án theo bản chấm gốc của Đề %d (Microsoft Forms, tháng 12/2024)." % de,
                "src": "Đề %d · câu %d" % (de, idx),
                "tags": ["de-thi", "de-%02d" % de],
            })
        total += len(out)
        report.append((de, len(out), MINUTES.get(de, DEFAULT_MINUTES)))
        if not args.dry:
            with open(os.path.join(OUT, "de%02d.json" % de), "w", encoding="utf-8") as fh:
                json.dump(out, fh, ensure_ascii=False, indent=1)

    print("%s %d questions from %d papers" % ("DRY" if args.dry else "wrote", total, len(files)))
    for de, n, mins in report:
        print("  Đề %2d: %d câu, %d phút" % (de, n, mins))
    print("topics:", json.dumps(topics, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())

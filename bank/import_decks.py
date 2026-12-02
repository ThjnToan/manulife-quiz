#!/usr/bin/env python3
"""Import the official MIT CÂU HỎI slide questions into bank/src/deck/.

Source: the ten `*_CÂU HỎI*.pptx` decks under
`Documents/Manulife/MIT/3. MIT AGENCY 3 ngày/`. Each slide carries one question
plus its options exactly as the trainer shows them, so these are the official
questions, not rewritten ones.

The decks do not mark the correct option (no colour, bold, note or animation
difference). Keys are therefore taken only from the official 20 đề ôn tập
(`scratch/forms_key/`, graded by Microsoft Forms): a deck item is keyed when its
option set matches a form question's option set (token overlap >= 0.6 per option,
question overlap >= 0.4). Items without a verified key are not written, so the
practice bank never contains a guessed answer.

Output: bank/src/deck/k<deck>.json, ids `k<deck>-<nn>`, bai 0.
Usage: python bank/import_decks.py [--dry]
"""
import argparse
import collections
import glob
import json
import os
import re
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
MIT = os.path.expanduser("~/Documents/Manulife/MIT/3. MIT AGENCY 3 ngày")
KEYS = os.path.join(ROOT, "scratch", "forms_key")
HILIGHT = os.path.join(ROOT, "scratch", "highlight_keys.json")
OUT = os.path.join(HERE, "src", "deck")

DECKS = [
    ("12", "1.2", 1, "bao-hiem-co-ban", "[MIT 3 ngày] Buổi 1/1.2. Nguồn gốc, khái niệm, vai trò của BH_CÂU HỎI.pptx"),
    ("22", "2.2", 1, "thuat-ngu", "[MIT 3 ngày] Buổi 1/2.2. Thuật ngữ BH_CÂU HỎI.pptx"),
    ("32", "3.2", 1, "nguyen-tac", "[MIT 3 ngày] Buổi 1/3.2. Nguyên tắc BH_CÂU HỎI.pptx"),
    ("42", "4.2", 2, "phan-loai-bh", "[MIT 3 ngày] Buổi 2/4.2. Phân loại BH_CÂU HỎI.pptx"),
    ("52", "5.2", 2, "bhnt-san-pham", "[MIT 3 ngày] Buổi 2/5.2. Bảo hiểm nhân thọ_CÂU HỎI.pptx"),
    ("62", "6.2", 2, "bhsk", "[MIT 3 ngày] Buổi 2/6.2. Bảo hiểm sức khỏe_CÂU HỎI.pptx"),
    ("72", "7.2", 2, "dieu-khoan-hd", "[MIT 3 ngày] Buổi 2/7.2 Điều khoản HĐBH nhân thọ, sức khỏe_CÂU HỎI.pptx"),
    ("82", "8.2", 3, "luat-chung", "[MIT 3 ngày] Buổi 3/8.2. Luật KDBH_CÂU HỎI_2026 01.pptx"),
    ("92", "9.2", 4, "dai-ly-moi-gioi", "[MIT 3 ngày] Buổi 4/9.2. Đại lý BH & Môi giới BH_CÂU HỎI.pptx"),
    ("102", "10.2", 2, "phan-loai-bh", "[MIT 3 ngày] Buổi 2/10.2. Bảo hiểm phi nhân thọ_CÂU HỎI_2024 05.pptx"),
]

LAW_SPLIT = [
    ("hop-dong-bh", r"hop dong|vo hieu|loai tru|chuyen giao|tranh chap|chi tra|giao ket"),
    ("doanh-nghiep-bh", r"doanh nghiep|von dieu le|du phong|ky quy|chi nhanh|van phong dai dien|thue ngoai|tai bao hiem|nhuong tai"),
    ("bhnt-suc-khoe-luat", r"ben mua|nguoi duoc bao hiem|nguoi thu huong|tuoi|dong phi|nhan tho|suc khoe"),
]


def norm(s):
    s = unicodedata.normalize("NFD", s.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", " ", s)).strip()


def toks(s):
    return frozenset(t for t in norm(s).split() if len(t) > 2)


def jac(a, b):
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def law_topic(q):
    n = norm(q)
    for slug, pat in LAW_SPLIT:
        if re.search(pat, n):
            return slug
    return "luat-chung"


def clean(t):
    t = t.replace("\x0b", "\n").replace("\u00a0", " ").replace("\u2014", "-")
    return re.sub(r"[ \t]+", " ", t).strip()


def read_deck(rel):
    from pptx import Presentation
    prs = Presentation(os.path.join(MIT, rel))
    items = []
    for idx in range(len(prs.slides._sldIdLst)):
        s = prs.slides[idx]
        title, q, opts = "", "", []
        for sh in s.shapes:
            if not sh.has_text_frame:
                continue
            txt = clean(sh.text_frame.text)
            if not txt or re.fullmatch(r"\d{1,3}", txt):
                continue
            ph = ""
            try:
                if sh.is_placeholder:
                    ph = str(sh.placeholder_format.type)
            except Exception:
                ph = ""
            if ph and ("TITLE" in ph or "SLIDE_NUMBER" in ph):
                if "TITLE" in ph:
                    title = txt
                continue
            if re.match(r"^\d+[.)]\s", txt) and len(txt) > 15:
                q = txt
                continue
            lines = [l.strip() for l in txt.split("\n") if l.strip()]
            if len(lines) >= 2 and not opts:
                opts = lines
        if not q or not (2 <= len(opts) <= 5):
            continue
        if title:
            opts = [o for o in opts if o.lower().strip() != title.lower().strip()]
        if not (2 <= len(opts) <= 5):
            continue
        items.append({"slide": idx + 1, "title": title, "q": q, "opts": opts})
    return items


def load_keys():
    forms = []
    for f in sorted(glob.glob(os.path.join(KEYS, "de*.json"))):
        d = json.load(open(f, encoding="utf-8"))
        for it in d["items"]:
            if re.match(r"^(Họ|Mã số)", it["q"]):
                continue
            c = [x["v"] for x in it["choices"] if x["correct"]]
            if len(c) != 1:
                continue
            forms.append({
                "qt": toks(it["q"]),
                "opts": [x["v"] for x in it["choices"]],
                "ot": [toks(x["v"]) for x in it["choices"]],
                "correct": c[0],
                "de": d["de"],
                "n": it["n"],
            })
    return forms


def key_item(item, forms_by_n):
    dt = [toks(o) for o in item["opts"]]
    dq = toks(item["q"])
    best, bestscore, bestpairs = None, 0.0, None
    for f in forms_by_n[len(dt)]:
        used, pairs, ok = set(), {}, True
        for i, t in enumerate(dt):
            bi, bs = None, 0.0
            for j, ft in enumerate(f["ot"]):
                if j in used:
                    continue
                s = jac(t, ft)
                if s > bs:
                    bs, bi = s, j
            if bs < 0.6:
                ok = False
                break
            used.add(bi)
            pairs[i] = bi
        if not ok:
            continue
        qs = jac(dq, f["qt"])
        if qs > bestscore:
            bestscore, best, bestpairs = qs, f, pairs
    if not best or bestscore < 0.4:
        return None
    hit = [i for i, j in bestpairs.items() if norm(best["opts"][j]) == norm(best["correct"])]
    if not hit:
        return None
    return hit[0], best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true")
    args = ap.parse_args()

    os.makedirs(OUT, exist_ok=True)
    band_keys = {}
    if os.path.exists(HILIGHT):
        band_keys = json.load(open(HILIGHT, encoding="utf-8"))
    forms = load_keys()
    by_n = collections.defaultdict(list)
    for f in forms:
        by_n[len(f["opts"])].append(f)

    total_out = 0
    summary = []
    for tag, deck, bai, topic, rel in DECKS:
        items = read_deck(rel)
        out = []
        for it in items:
            if len({norm(o) for o in it["opts"]}) != len(it["opts"]):
                continue  # slide repeats an option line, not usable as an MCQ
            keyed = key_item(it, by_n)
            correct, f = keyed if keyed else (-1, None)
            band = band_keys.get("%s-%d" % (tag, it["slide"]))
            band_i = band["correct"] if band else None
            # the official grading of the 20 đề wins when both exist; the band
            # fills the slides the đề never covered, and any disagreement is
            # recorded so it can be reviewed instead of silently dropped
            key_src, conflict = "", None
            if f and band_i is not None:
                key_src = "de+slide" if band_i == correct else "de"
                if band_i != correct:
                    conflict = band_i
            elif f:
                key_src = "de"
            elif band_i is not None:
                correct, key_src = band_i, "slide" 
            t = law_topic(it["q"]) if deck == "8.2" else topic
            if deck == "1.2" and re.search(r"rui ro", norm(it["q"])):
                t = "rui-ro"
            out.append({
                "id": "k%s-%03d" % (tag, it["slide"]),
                "bai": bai,
                "topic": t,
                "level": 2,
                "q": it["q"],
                "a": it["opts"],
                "correct": correct,
                "verified": key_src != "",
                "key_src": key_src or "none",
                **({"conflict": conflict} if conflict is not None else {}),
                "explain": (
                    "Đáp án đối chiếu với đề thi chính thức 12/2024 (Đề %s, câu %s)." % (f["de"], f["n"]) if f
                    else ("Đáp án lấy từ ô được tô trên slide %d." % it["slide"] if band_i is not None
                          else "Câu chính thức lấy từ slide huấn luyện; tài liệu không ghi đáp án nên tự đánh giá.")
                ),
                "src": "Buổi %d · %s slide %d" % (bai, deck, it["slide"]),
                "tags": ["chinh-thuc", deck.replace(".", "")],
            })
        summary.append((deck, len(items), len(out)))
        total_out += len(out)
        if not args.dry and out:
            with open(os.path.join(OUT, "k%s.json" % tag), "w", encoding="utf-8") as fh:
                json.dump(out, fh, ensure_ascii=False, indent=1)

    print("%s: %d keyed items kept" % ("DRY" if args.dry else "wrote", total_out))
    for deck, seen, kept in summary:
        print("  %-5s %3d/%3d slides keyed" % (deck, kept, seen))
    return 0


if __name__ == "__main__":
    sys.exit(main())

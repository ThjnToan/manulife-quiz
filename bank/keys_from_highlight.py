#!/usr/bin/env python3
"""Read the answer key from the highlight band on each CÂU HỎI slide.

Every question slide carries one empty, full-width rectangle that wipes in on
click and sits over the correct option (Toàn: "câu đáp án nào được tô sẽ là câu
đáp án đúng"). python-pptx gives the band geometry exactly; the option each band
covers is read from the PDF render of the same deck (PowerPoint COM export), so
line positions come from the real layout instead of a guessed line height.

Modes
  --eval    compare against the keys already verified from the 20 đề
  --apply   write keys for slides that currently have none

Writes `scratch/highlight_keys.json`: {"<deck>-<slide>": {"correct": i, "conf": m}}.
"""
import argparse
import glob
import json
import os
import re
import sys
import unicodedata

import fitz
from PIL import ImageFont
from pptx import Presentation

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
MIT = os.path.expanduser("~/Documents/Manulife/MIT/3. MIT AGENCY 3 ngày")
PDF = os.path.join(ROOT, "scratch", "pdf")
OUT = os.path.join(ROOT, "scratch", "highlight_keys.json")

DECKS = [
    ("12", "1.2. Nguồn gốc, khái niệm, vai trò của BH_CÂU HỎI"),
    ("22", "2.2. Thuật ngữ BH_CÂU HỎI"),
    ("32", "3.2. Nguyên tắc BH_CÂU HỎI"),
    ("42", "4.2. Phân loại BH_CÂU HỎI"),
    ("52", "5.2. Bảo hiểm nhân thọ_CÂU HỎI"),
    ("62", "6.2. Bảo hiểm sức khỏe_CÂU HỎI"),
    ("72", "7.2 Điều khoản HĐBH nhân thọ, sức khỏe_CÂU HỎI"),
    ("82", "8.2. Luật KDBH_CÂU HỎI_2026 01"),
    ("92", "9.2. Đại lý BH & Môi giới BH_CÂU HỎI"),
    ("102", "10.2. Bảo hiểm phi nhân thọ_CÂU HỎI_2024 05"),
]


def norm(s):
    s = unicodedata.normalize("NFD", s.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", " ", s)).strip()


def deck_path(name):
    hits = glob.glob(os.path.join(MIT, "*", name + ".pptx"))
    if not hits:
        raise SystemExit("deck not found: " + name)
    return hits[0]


def slide_parts(slide):
    """Return (band geometry, options-box geometry, option count) for a slide."""
    band, box = None, None
    xml = slide._element.xml
    for sh in slide.shapes:
        txt = sh.text_frame.text.strip() if sh.has_text_frame else ""
        if txt:
            if re.fullmatch(r"\d{1,3}", txt):
                continue
            lines = [l.strip() for l in txt.split("\n") if l.strip()]
            if len(lines) >= 2 and box is None and not re.match(r"^\d+[.)]\s", txt):
                keep = [l for l in lines if not re.match(r"^\d+[.)]\s", l)]
                sizes = []
                for para in sh.text_frame.paragraphs:
                    t = "".join(r.text for r in para.runs).strip()
                    if not t or re.match(r"^\d+[.)]\s", t):
                        continue
                    sz = [r.font.size.pt for r in para.runs if r.font.size]
                    sizes.append(max(sz) if sz else None)
                tf = sh.text_frame
                box = {"top": sh.top / 914400, "h": sh.height / 914400,
                       "left": sh.left / 914400, "w": sh.width / 914400,
                       "ml": (tf.margin_left or 91440) / 914400,
                       "mr": (tf.margin_right or 91440) / 914400,
                       "opts": keep, "sizes": sizes, "n": len(keep)}
            continue
        if ('spTgt spid="%d"' % sh.shape_id) in xml and band is None:
            band = {"top": sh.top / 914400, "h": sh.height / 914400,
                    "left": sh.left / 914400, "w": sh.width / 914400}
    return band, box


MARKER = re.compile(r"^\s*([a-dA-D]|\d{1,2}|[•▪\-–])\s*[.)·]?\s+")


def page_lines(page):
    """Text lines with bboxes. The PDF carries the list markers (\"A. \") that
    python-pptx does not return, so the marker is stripped for matching."""
    out = []
    for block in page.get_text("dict")["blocks"]:
        for line in block.get("lines", []):
            text = "".join(sp["text"] for sp in line["spans"]).strip()
            if not text:
                continue
            bare = MARKER.sub("", text)
            size = max((sp.get("size") or 0) for sp in line["spans"]) or 18.0
            out.append((bare, line["bbox"][1], line["bbox"][3], size))
    return out


def options_window(box):
    """Vertical window (in points) that holds the options, from the pptx box."""
    top = box["top"] * 72.0
    return top, top + box["h"] * 72.0


def wrap_lines(text, width_px, pt):
    key = (text, round(width_px), round(pt, 1))
    if key in _WRAP:
        return _WRAP[key]
    f = _font(pt)
    words = text.split()
    lines, cur = 1, ""
    for w in words:
        t = (cur + " " + w).strip()
        if f.getlength(t) <= width_px:
            cur = t
        else:
            lines += 1
            cur = w
    _WRAP[key] = lines
    return lines


_WRAP = {}
_FONTS = {}


def _font(pt):
    k = max(6, int(round(pt * 96 / 72)))
    if k not in _FONTS:
        _FONTS[k] = ImageFont.truetype("C:/Windows/Fonts/arial.ttf", k)
    return _FONTS[k]


def pick_option(band, box, lines):
    """Assign the highlight band to an option.

    Gaps between PDF text lines are uniform (every paragraph, wrapped or not,
    sits on the same pitch), so lines are grouped by *predicted* wrap counts:
    python-pptx gives the option text and font size, PIL measures the wrap at the
    box width, and the option boundaries follow from the cumulative line counts.
    """
    n = box["n"]
    top, bottom = options_window(box)
    rows = sorted([ln for ln in lines if top - 6 <= ln[1] <= bottom + 6], key=lambda t: t[1])
    if len(rows) < n or n < 2:
        return None
    width_px = max(40.0, (box["w"] - box.get("ml", 0.1) - box.get("mr", 0.1)) * 96)
    sizes = box.get("sizes") or []
    pred = []
    for i, text in enumerate(box["opts"]):
        pt = (sizes[i] if i < len(sizes) and sizes[i] else 24.0)
        pred.append(max(1, wrap_lines(text, width_px, pt)))
    total_pred = sum(pred)
    y_band = band["top"] * 72.0

    y0b = band["top"] * 72.0
    y1b = (band["top"] + band["h"]) * 72.0
    nrows = len(rows)

    def score(comp):
        # comp[i] = number of text lines used by option i
        acc, spans = 0, []
        for cnt in comp:
            spans.append((rows[acc][1], rows[min(acc + cnt - 1, nrows - 1)][2]))
            acc += cnt
        pen = 0.0
        best, bestd = None, 1e9
        for i, (y0, y1) in enumerate(spans):
            d = abs(y0 - y0b) + abs(y1 - y1b)
            if d < bestd:
                best, bestd = i, d
            pen += abs(comp[i] - (pred[i] if i < len(pred) else 1))
        return bestd + 4.0 * pen, best

    # enumerate every way to split the real line count into n options
    comps = []

    def gen(prefix, left, parts):
        if parts == 1:
            if left >= 1:
                comps.append(prefix + [left])
            return
        for k in range(1, left - parts + 2):
            gen(prefix + [k], left - k, parts - 1)

    gen([], nrows, n)
    if not comps:
        return None
    bestcomp, bestscore = None, 1e9
    for c in comps:
        sc, idx = score(c)
        if sc < bestscore:
            bestcomp, bestscore = (c, idx), sc
    return bestcomp[1] if bestcomp else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--eval", action="store_true")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    known = {}
    for f in glob.glob(os.path.join(HERE, "src", "deck", "k*.json")):
        tag = os.path.basename(f)[1:3]
        for it in json.load(open(f, encoding="utf-8")):
            if it["correct"] >= 0:
                m = re.search(r"slide (\d+)", it["src"])
                if m:
                    known[(tag, int(m.group(1)))] = it["correct"]

    total, agree, disagree, missing = 0, 0, 0, 0
    out, detail = {}, []
    for tag, name in DECKS:
        prs = Presentation(deck_path(name))
        pdf_path = os.path.join(PDF, name + ".pdf")
        if not os.path.exists(pdf_path):
            print("!! no pdf for", name)
            continue
        doc = fitz.open(pdf_path)
        for idx in range(len(prs.slides._sldIdLst)):
            if idx >= len(doc):
                break
            band, box = slide_parts(prs.slides[idx])
            if not band or not box:
                continue
            lines = page_lines(doc[idx])
            got = pick_option(band, box, lines)
            if got is None or got >= box["n"]:
                missing += 1
                continue
            k = known.get((tag, idx + 1))
            if k is not None:
                total += 1
                if got == k:
                    agree += 1
                else:
                    disagree += 1
                    if len(detail) < 10:
                        detail.append((tag, idx + 1, k, got))
            out["%s-%d" % (tag, idx + 1)] = {"correct": got}
        doc.close()

    print("known slides read: %d | agree: %d | disagree: %d | unreadable: %d"
          % (total, agree, disagree, missing))
    if total:
        print("precision: %.1f%%" % (100.0 * agree / total))
    for d in detail:
        print("  mismatch", d)
    json.dump(out, open(OUT, "w", encoding="utf-8"), ensure_ascii=False)
    print("wrote", OUT, "with", len(out), "keys")
    return 0


if __name__ == "__main__":
    sys.exit(main())

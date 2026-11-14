#!/usr/bin/env python3
"""Assemble learn.html from bank/learn_template.html + brand assets + bank.json.

Run after `python bank/build_bank.py`:
    python bank/_build_learn.py
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TEMPLATE = os.path.join(HERE, "learn_template.html")
DASH_TPL = os.path.join(HERE, "dashboard_template.html")
INDEX = os.path.join(ROOT, "index.html")
BANK = os.path.join(ROOT, "bank.json")
OUT = os.path.join(ROOT, "learn.html")
DASH_OUT = os.path.join(ROOT, "dashboard.html")


def brand_assets():
    """Read the font faces and the logo from index.html, the single source."""
    src = open(INDEX, encoding="utf-8").read()
    a = src.find("/*FONTS_BEGIN*/")
    b = src.find("/*FONTS_END*/")
    if a < 0 or b < 0:
        raise SystemExit("index.html is missing the FONTS markers")
    fonts = src[a:b + len("/*FONTS_END*/")]
    i = src.find('<svg class="mlogo"')
    if i < 0:
        raise SystemExit("index.html is missing the Manulife logo")
    j = src.find("</svg>", i)
    if j < 0:
        raise SystemExit("logo svg is not closed")
    logo = src[i:j + len("</svg>")]
    return fonts, logo


def main():
    tpl = open(TEMPLATE, encoding="utf-8").read()
    fonts, logo = brand_assets()
    bank = json.load(open(BANK, encoding="utf-8"))

    if "/*FONTS*/" not in tpl:
        print("template is missing /*FONTS*/")
        return 1
    html = tpl.replace("/*FONTS*/", fonts, 1)
    html = html.replace("<!--LOGO-->", logo, 1)
    payload = json.dumps(bank, ensure_ascii=False, separators=(",", ":"))
    payload = payload.replace("</", "<\\/")
    if "/*BANK_JSON*/null" not in html:
        print("template is missing /*BANK_JSON*/null")
        return 1
    html = html.replace("/*BANK_JSON*/null", payload, 1)

    leftovers = [m for m in ("/*FONTS*/", "<!--LOGO-->", "/*BANK_JSON*/") if m in html]
    if leftovers:
        print("unreplaced placeholders:", leftovers)
        return 1
    if "\u2014" in html:
        print("em-dash found in output")
        return 1

    open(OUT, "w", encoding="utf-8").write(html)
    kb = len(html.encode("utf-8")) / 1024
    print("wrote %s (%.0f KB, %d questions, %d exams)" % (OUT, kb, len(bank["questions"]), len(bank["exams"])))
    # sanity: bank must parse out of the page
    m = re.search(r"const BANK = (\{.*?\});\n", html, re.S)
    if not m:
        print("could not re-read embedded BANK")
        return 1
    back = json.loads(m.group(1).replace("<\\/", "</"))
    assert len(back["questions"]) == len(bank["questions"]), "embedded bank mismatch"
    print("embedded bank re-read OK")

    dash = open(DASH_TPL, encoding="utf-8").read()
    dash = dash.replace("/*FONTS*/", fonts, 1).replace("<!--LOGO-->", logo, 1)
    if "/*FONTS*/" in dash or "<!--LOGO-->" in dash:
        print("dashboard placeholder not replaced")
        return 1
    if "\u2014" in dash:
        print("em-dash found in dashboard")
        return 1
    open(DASH_OUT, "w", encoding="utf-8").write(dash)
    print("wrote %s (%.0f KB)" % (DASH_OUT, len(dash.encode("utf-8")) / 1024))
    return 0


if __name__ == "__main__":
    sys.exit(main())

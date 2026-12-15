"""docs/guide/guide.html -> an editable Word file of the guide (for Florian
to rewrite): headings, numbered steps (restarting per section), tables,
shaded notes, the screenshots, links, plus an editing note and an appendix
listing the code. Needs python-docx (pip install python-docx).

    python tools/guide_docx.py "Weathering – Step-by-step guide.docx"
"""
import re
import sys
from datetime import date
from html.parser import HTMLParser
from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

REPO = Path(__file__).resolve().parents[1]
GUIDE = REPO / "docs/guide/guide.html"
IMG = REPO / "docs/guide/img"
GH = "https://github.com/mCrozzoli/weathering/blob/main/"
GREY = RGBColor(0x5D, 0x6A, 0x74)

CODE = [  # (shown, what it is, path in the repo or "")
    ("Weathering.command · Weathering demo.command · Weathering live sound.command", "the double-click launchers", ""),
    ("app/", "the local app (Python): serves the page, talks to the hub, keeps the show", "app"),
    ("app/static/", "the page (= the web app online): live view, setup, boards", "app/static"),
    ("app/static/js/pipeline.js", "the twelve-hour reading of the data: SOM, PCA, k-means, IForest, openness", "app/static/js/pipeline.js"),
    ("app/static/js/mlp.js", "the taught mapping (MLP)", "app/static/js/mlp.js"),
    ("app/static/js/twin.js", "the twin: Florian’s jitterbug and uneven-pull solver", "app/static/js/twin.js"),
    ("firmware/weathering_body/", "the sculpture board: four Dynamixel motors, calibration, safety", "firmware/weathering_body/weathering_body.ino"),
    ("firmware/weathering_sensor/", "the sensor box: SCD30 (and optional light / sound level)", "firmware/weathering_sensor/weathering_sensor.ino"),
    ("firmware/weathering_hub/", "the hub: radio ⇄ USB", "firmware/weathering_hub/weathering_hub.ino"),
    ("sc/weathering_sound.scd", "the sound: four panels, touch, CoFlo; Florian’s voices (optional)", "sc/weathering_sound.scd"),
    ("docs/HARDWARE.md", "parts, wiring, calibration, USB commands", "docs/HARDWARE.md"),
    ("docs/PROTOCOL.md", "the language the boards and the app speak", "docs/PROTOCOL.md"),
    ("CREDITS.md", "who and what (people, methods, libraries, licences)", "CREDITS.md"),
]


def docs_html():
    """The guide's body, reshaped for Word: callouts as quotes, the
    'You should see' labels written out, an editing note and the appendix."""
    s = GUIDE.read_text()
    body = s[s.index("<body>") + 6: s.index("</body>")]
    body = re.sub(r"<!--.*?-->", "", body, flags=re.S)
    body = re.sub(r'(<p class="sub">.*?</p>)',
                  rf'<p class="grey">Last updated: {date.today():%-d %B %Y}</p>\1'
                  '<p class="grey"><b>Editing note.</b> This document is where the guide’s text is written. '
                  'Change anything; when it is settled it goes back into the repo and the PDF '
                  '(docs/guide/guide.html). Open points: rewrite the “How it fits together” box; '
                  'screenshots will be redone after the first hardware tests.</p>', body, count=1, flags=re.S)
    body = body.replace('<p class="sub">', '<p class="italic">')
    body = re.sub(r'<div class="note">(.*?)</div>', r"<blockquote>\1</blockquote>", body, flags=re.S)
    body = re.sub(r'<div class="warn">(.*?)</div>', r"<blockquote><b>⚠ </b>\1</blockquote>", body, flags=re.S)
    body = body.replace('<p class="see">', "<p><b>✓ You should see:</b> ")
    body = re.sub(r'<div class="toc">(.*?)</div>\s*(?=<div class="note"|<blockquote)',
                  lambda m: "<p><b>Contents</b></p><ul>" + "".join(f"<li>{x}</li>" for x in re.findall(r"<div>(.*?)</div>", m.group(1))) + "</ul>",
                  body, flags=re.S)
    body = re.sub(r'<ul class="check">(.*?)</ul>', lambda m: "<ul>" + m.group(1).replace("<li>", "<li>☐ ") + "</ul>", body, flags=re.S)
    body = re.sub(r'<figcaption>(.*?)</figcaption>', r'<p class="grey"><i>\1</i></p>', body, flags=re.S)
    rows = "".join(f'<tr><td>{f"<a href=\"{GH}{p}\">{n}</a>" if p else n}</td><td>{d}</td></tr>' for n, d, p in CODE)
    body += ("<h2>Appendix · The code</h2><p>Everything is in one public repository: "
             '<a href="https://github.com/mCrozzoli/weathering">github.com/mCrozzoli/weathering</a>. The web app: '
             '<a href="https://mcrozzoli.github.io/weathering/">mcrozzoli.github.io/weathering</a>.</p>'
             f"<table><tr><th>File</th><th>What it is</th></tr>{rows}</table>")
    return body


def shade(par, fill):
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear"); shd.set(qn("w:color"), "auto"); shd.set(qn("w:fill"), fill)
    par._p.get_or_add_pPr().append(shd)


def add_link(par, url, text):
    r_id = par.part.relate_to(url, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink", is_external=True)
    h = OxmlElement("w:hyperlink"); h.set(qn("r:id"), r_id)
    r = OxmlElement("w:r"); rpr = OxmlElement("w:rPr")
    c = OxmlElement("w:color"); c.set(qn("w:val"), "2F7D95"); rpr.append(c)
    u = OxmlElement("w:u"); u.set(qn("w:val"), "single"); rpr.append(u)
    r.append(rpr)
    t = OxmlElement("w:t"); t.text = text; t.set(qn("xml:space"), "preserve"); r.append(t)
    h.append(r); par._p.append(h)


class ToDocx(HTMLParser):
    def __init__(self, doc):
        super().__init__(convert_charrefs=True)
        self.doc = doc
        self.par = None
        self.fmt = {"b": 0, "i": 0, "code": 0}
        self.lists = []            # [kind, count]
        self.rows = None           # table being collected
        self.quote = self.pre = self.grey = False
        self.href = None
        self.link_text = ""
        self.skip = 0

    def paragraph(self):
        self.par = self.doc.add_paragraph()
        if self.quote:
            shade(self.par, "EEF3F5"); self.par.paragraph_format.left_indent = Cm(0.4)
        return self.par

    def handle_starttag(self, tag, a):
        a = dict(a)
        cls = a.get("class", "")
        if tag in ("head", "style", "title"): self.skip += 1
        elif tag in ("h1", "h2", "h3"): self.par = self.doc.add_heading(level={"h1": 0, "h2": 1, "h3": 2}[tag])
        elif tag == "p":
            self.grey = cls == "grey"
            if cls == "italic": self.fmt["i"] += 1; self._italic_p = True
            self.paragraph()
        elif tag in ("ol", "ul"): self.lists.append([tag, 0])
        elif tag == "li":
            kind = self.lists[-1]
            if kind[0] == "ol":               # numbers as text: each section starts at 1
                kind[1] += 1
                self.par = self.doc.add_paragraph()
                pf = self.par.paragraph_format
                pf.left_indent = Cm(0.8); pf.first_line_indent = Cm(-0.6); pf.tab_stops.add_tab_stop(Cm(0.8))
                self.par.add_run(f"{kind[1]}.\t").bold = True
            else:
                self.par = self.doc.add_paragraph(style="List Bullet")
        elif tag == "blockquote": self.quote = True; self.paragraph()
        elif tag == "pre":
            self.pre = True; self.paragraph(); self.par.paragraph_format.left_indent = Cm(0.8); shade(self.par, "F2F5F6")
        elif tag == "br" and self.par is not None: self.par.add_run().add_break()
        elif tag in ("b", "strong"): self.fmt["b"] += 1
        elif tag in ("i", "em"): self.fmt["i"] += 1
        elif tag == "code": self.fmt["code"] += 1
        elif tag == "a": self.href, self.link_text = a.get("href"), ""
        elif tag == "table": self.rows = []
        elif tag == "tr": self.rows.append([])
        elif tag in ("td", "th"): self.rows[-1].append([])
        elif tag == "img":
            src = IMG / Path(a.get("src", "")).name
            if src.exists():
                self.doc.add_picture(str(src), width=Cm(15.5))
                self.doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER
            self.par = None

    def handle_endtag(self, tag):
        if tag in ("head", "style", "title"): self.skip -= 1
        elif tag in ("b", "strong"): self.fmt["b"] -= 1
        elif tag in ("i", "em"): self.fmt["i"] -= 1
        elif tag == "code": self.fmt["code"] -= 1
        elif tag in ("ol", "ul"): self.lists.pop()
        elif tag == "p":
            if getattr(self, "_italic_p", False): self.fmt["i"] -= 1; self._italic_p = False
            self.grey = False; self.par = None
        elif tag == "blockquote": self.quote = False; self.par = None
        elif tag == "pre": self.pre = False; self.par = None
        elif tag == "li": self.par = None
        elif tag == "a":
            if self.rows is not None: self.rows[-1][-1].append(("link", self.href, self.link_text))
            elif self.par is not None: add_link(self.par, self.href, self.link_text)
            self.href = None
        elif tag == "table": self.table(); self.rows = None

    def table(self):
        ncol = max(len(r) for r in self.rows)
        t = self.doc.add_table(rows=0, cols=ncol)
        t.style = "Table Grid"
        for ri, row in enumerate(self.rows):
            cells = t.add_row().cells
            for ci, items in enumerate(row):
                p = cells[ci].paragraphs[0]
                for item in items:
                    if item[0] == "link":
                        add_link(p, item[1], item[2])
                        continue
                    _, text, f = item
                    run = p.add_run(text)
                    run.bold = bool(f["b"]) or ri == 0
                    run.italic = bool(f["i"])
                    run.font.size = Pt(9.5)
                    if f["code"]: run.font.name = "Menlo"; run.font.size = Pt(9)
        self.doc.add_paragraph()

    def handle_data(self, data):
        if self.skip: return
        if not self.pre: data = re.sub(r"\s+", " ", data)
        if self.href is not None: self.link_text += data; return
        if self.rows is not None:
            if self.rows and self.rows[-1]: self.rows[-1][-1].append(("text", data, dict(self.fmt)))
            return
        if self.par is None:
            if not data.strip(): return
            self.paragraph()
        run = self.par.add_run(data)
        run.bold = bool(self.fmt["b"]); run.italic = bool(self.fmt["i"])
        if self.fmt["code"] or self.pre: run.font.name = "Menlo"; run.font.size = Pt(9)
        if self.grey: run.font.color.rgb = GREY


def main(out):
    doc = Document()
    doc.styles["Normal"].font.name = "Helvetica"
    doc.styles["Normal"].font.size = Pt(10.5)
    for sec in doc.sections:
        sec.left_margin = sec.right_margin = Cm(2.2)
        sec.top_margin = sec.bottom_margin = Cm(2)
    ToDocx(doc).feed(docs_html())
    doc.save(out)
    print(out)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "Weathering – Step-by-step guide.docx")

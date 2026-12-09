#!/usr/bin/env python3
"""
Converte um .docx (OOXML) em HTML fiel: reproduz fonte, tamanho, recuo,
espacamento, alinhamento, numeracao e tabelas conforme definidos no arquivo.
Preserva placeholders {{handlebars}}, remendando os que o Word quebrou em
runs diferentes.
"""
import re
import sys
import html
import zipfile
import xml.etree.ElementTree as ET
from collections import defaultdict

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def q(tag):
    return f"{{{W}}}{tag}"


def val(el, default=None):
    """Le w:val de um elemento; toggles sem w:val valem True."""
    if el is None:
        return default
    v = el.get(q("val"))
    return default if v is None else v


def onoff(pr, tag):
    """Toggle do Word: presente sem val = ligado; val 0/false = desligado."""
    el = pr.find(q(tag)) if pr is not None else None
    if el is None:
        return None
    v = el.get(q("val"))
    if v is None:
        return True
    return v not in ("0", "false", "none")


def twips(v, factor=20.0):
    try:
        return float(v) / factor
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------- numeracao

ROMAN = [(1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"),
         (90, "xc"), (50, "l"), (40, "xl"), (10, "x"), (9, "ix"),
         (5, "v"), (4, "iv"), (1, "i")]


def to_roman(n):
    out = ""
    for v, s in ROMAN:
        while n >= v:
            out += s
            n -= v
    return out


def to_letter(n):
    out = ""
    while n > 0:
        n, r = divmod(n - 1, 26)
        out = chr(97 + r) + out
    return out


def fmt_num(n, numfmt):
    if numfmt == "decimal":
        return str(n)
    if numfmt == "lowerLetter":
        return to_letter(n)
    if numfmt == "upperLetter":
        return to_letter(n).upper()
    if numfmt == "lowerRoman":
        return to_roman(n)
    if numfmt == "upperRoman":
        return to_roman(n).upper()
    if numfmt == "decimalZero":
        return f"{n:02d}"
    return str(n)


class Numbering:
    """Resolve numId+ilvl no rotulo textual, replicando o contador do Word."""

    def __init__(self, xml_bytes):
        self.abstract = {}
        self.num2abs = {}
        self.counters = defaultdict(dict)
        if not xml_bytes:
            return
        root = ET.fromstring(xml_bytes)
        for an in root.findall(q("abstractNum")):
            aid = an.get(q("abstractNumId"))
            lvls = {}
            for lvl in an.findall(q("lvl")):
                ilvl = int(lvl.get(q("ilvl")))
                ppr = lvl.find(q("pPr"))
                ind = ppr.find(q("ind")) if ppr is not None else None
                lvls[ilvl] = {
                    "numFmt": val(lvl.find(q("numFmt")), "decimal"),
                    "lvlText": val(lvl.find(q("lvlText")), ""),
                    "start": int(val(lvl.find(q("start")), "1")),
                    "left": twips(ind.get(q("left"))) if ind is not None else None,
                    "hanging": twips(ind.get(q("hanging"))) if ind is not None else None,
                    "firstLine": twips(ind.get(q("firstLine"))) if ind is not None else None,
                }
            self.abstract[aid] = lvls
        for num in root.findall(q("num")):
            nid = num.get(q("numId"))
            a = num.find(q("abstractNumId"))
            if a is not None:
                self.num2abs[nid] = a.get(q("val"))

    def level(self, num_id, ilvl):
        aid = self.num2abs.get(num_id)
        if aid is None:
            return None
        return self.abstract.get(aid, {}).get(ilvl)

    def label(self, num_id, ilvl):
        lvl = self.level(num_id, ilvl)
        if lvl is None:
            return "", None
        c = self.counters[num_id]
        c[ilvl] = c.get(ilvl, self.abstract[self.num2abs[num_id]][ilvl]["start"] - 1) + 1
        # niveis mais profundos reiniciam
        for deeper in [k for k in c if k > ilvl]:
            c.pop(deeper)

        text = lvl["lvlText"]
        if lvl["numFmt"] == "bullet":
            return (text or "•"), lvl

        def repl(m):
            i = int(m.group(1)) - 1
            sub = self.level(num_id, i)
            if sub is None:
                return ""
            start = sub["start"]
            n = c.get(i, start)
            return fmt_num(n, sub["numFmt"])

        return re.sub(r"%(\d)", repl, text), lvl


# ---------------------------------------------------------------- estilos

class Styles:
    def __init__(self, xml_bytes):
        self.para = {}
        self.default_para = None
        self.doc_rpr = {}
        if not xml_bytes:
            return
        root = ET.fromstring(xml_bytes)
        dd = root.find(q("docDefaults"))
        if dd is not None:
            rpd = dd.find(q("rPrDefault"))
            if rpd is not None:
                self.doc_rpr = run_props(rpd.find(q("rPr")))
        for st in root.findall(q("style")):
            if st.get(q("type")) != "paragraph":
                continue
            sid = st.get(q("styleId"))
            self.para[sid] = {
                "basedOn": val(st.find(q("basedOn"))),
                "pPr": st.find(q("pPr")),
                "rPr": st.find(q("rPr")),
            }
            if st.get(q("default")) == "1":
                self.default_para = sid

    def chain(self, sid):
        """Cadeia de heranca, da base para a folha."""
        out, seen = [], set()
        while sid and sid in self.para and sid not in seen:
            seen.add(sid)
            out.append(sid)
            sid = self.para[sid]["basedOn"]
        return list(reversed(out))


def run_props(rpr):
    """Extrai formatacao de run num dict simples."""
    p = {}
    if rpr is None:
        return p
    b = onoff(rpr, "b")
    if b is not None:
        p["b"] = b
    i = onoff(rpr, "i")
    if i is not None:
        p["i"] = i
    strike = onoff(rpr, "strike")
    if strike is not None:
        p["strike"] = strike
    caps = onoff(rpr, "smallCaps")
    if caps is not None:
        p["smallCaps"] = caps
    u = rpr.find(q("u"))
    if u is not None:
        p["u"] = val(u, "single")
    sz = rpr.find(q("sz"))
    if sz is not None:
        p["sz"] = twips(val(sz), 2.0)  # meio-ponto -> pt
    col = rpr.find(q("color"))
    if col is not None:
        v = val(col)
        if v and v != "auto":
            p["color"] = "#" + v
    hl = rpr.find(q("highlight"))
    if hl is not None:
        p["highlight"] = val(hl)
    fonts = rpr.find(q("rFonts"))
    if fonts is not None:
        f = fonts.get(q("ascii")) or fonts.get(q("hAnsi")) or fonts.get(q("cs"))
        if f:
            p["font"] = f
    va = rpr.find(q("vertAlign"))
    if va is not None:
        p["vertAlign"] = val(va)
    return p


def para_props(ppr):
    p = {}
    if ppr is None:
        return p
    jc = ppr.find(q("jc"))
    if jc is not None:
        p["jc"] = val(jc)
    ind = ppr.find(q("ind"))
    if ind is not None:
        for k, a in (("left", "left"), ("right", "right"),
                     ("firstLine", "firstLine"), ("hanging", "hanging")):
            v = ind.get(q(a))
            if v is not None:
                p[k] = twips(v)
    sp = ppr.find(q("spacing"))
    if sp is not None:
        for k in ("before", "after"):
            v = sp.get(q(k))
            if v is not None:
                p[k] = twips(v)
        line = sp.get(q("line"))
        if line is not None:
            rule = sp.get(q("lineRule"), "auto")
            p["line"] = (twips(line, 240.0) if rule == "auto" else twips(line))
            p["lineRule"] = rule
    if ppr.find(q("keepNext")) is not None:
        p["keepNext"] = True
    bdr = ppr.find(q("pBdr"))
    if bdr is not None:
        for side in ("top", "bottom", "left", "right"):
            b = bdr.find(q(side))
            if b is not None and val(b) not in (None, "nil", "none"):
                sz = b.get(q("sz"))
                w = max(1, round(float(sz) / 8.0)) if sz else 1
                c = b.get(q("color"), "000000")
                c = "#000" if c == "auto" else "#" + c
                p[f"bdr_{side}"] = f"{w}px solid {c}"
    shd = ppr.find(q("shd"))
    if shd is not None:
        f = shd.get(q("fill"))
        if f and f not in ("auto", "FFFFFF"):
            p["shd"] = "#" + f
    return p


# ---------------------------------------------------------------- conversor

# Colunas da tabela de itens numerados: uma por nivel de numero, mais o texto.
# O alinhamento passa a vir da estrutura da tabela, nao de recuo em CSS.
GRID_COLS = ["22pt", "28pt", "36pt", "auto"]

# numero digitado a mao no inicio do paragrafo: "6.", "2.3.2.", "9.2.1."
TYPED_NUM = re.compile(r"^\s*(\d+(?:\.\d+)*\.)[ \t ]*")

# largura aproximada de um rotulo numerico, em fracao do tamanho da fonte
_CHAR_EM = {".": 0.28, " ": 0.28}


def label_width(label, font_pt):
    """Largura estimada do rotulo em pt (digitos ~0.556em em Arial/Trebuchet)."""
    return sum(_CHAR_EM.get(ch, 0.556) for ch in label) * font_pt


class Converter:
    def __init__(self, path):
        self.z = zipfile.ZipFile(path)
        self.normalize = set()
        self.styles = Styles(self._read("word/styles.xml"))
        self.num = Numbering(self._read("word/numbering.xml"))
        self.doc = ET.fromstring(self._read("word/document.xml"))
        self.fonts_used = set()

    def _read(self, name):
        try:
            return self.z.read(name)
        except KeyError:
            return None

    def blocks(self, el):
        """Filhos de bloco em ordem, atravessando w:sdt (content controls)."""
        for ch in el:
            if ch.tag in (q("p"), q("tbl")):
                yield ch
            elif ch.tag in (q("sdt"), q("sdtContent")):
                yield from self.blocks(ch)

    def mark_range(self, start_needle, end_needle):
        """Marca para normalizacao os paragrafos entre dois marcos do texto."""
        paras = list(self.doc.iter(q("p")))
        text = ["".join(t.text or "" for t in p.iter(q("t"))) for p in paras]
        i = next((k for k, t in enumerate(text) if start_needle in t), None)
        if i is None:
            return 0
        j = next((k for k in range(i + 1, len(paras)) if end_needle in text[k]), len(paras))
        chosen = paras[i + 1:j]
        self.normalize.update(chosen)
        return len(chosen)

    def render_blocks(self, el):
        out, buf = [], []
        for ch in self.blocks(el):
            if ch.tag == q("p") and ch in self.normalize:
                buf.append(ch)
                continue
            if buf:
                out.append(self.render_outline(buf))
                buf = []
            out.append(self.render_p(ch) if ch.tag == q("p") else self.render_tbl(ch))
        if buf:
            out.append(self.render_outline(buf))
        return "\n".join(out)

    # ---- propriedades efetivas (estilo + direto) ----
    def effective(self, ppr):
        pp, rp = {}, dict(self.styles.doc_rpr)
        sid = val(ppr.find(q("pStyle"))) if ppr is not None else None
        chain = self.styles.chain(sid or self.styles.default_para)
        for s in chain:
            st = self.styles.para[s]
            pp.update(para_props(st["pPr"]))
            rp.update(run_props(st["rPr"]))
        pp.update(para_props(ppr))
        if ppr is not None:
            rp.update(run_props(ppr.find(q("rPr"))))
        return pp, rp, sid

    # ---- estilo CSS ----
    def para_css(self, pp, rp, extra_left=0.0):
        css = []
        jc = pp.get("jc")
        if jc:
            css.append("text-align:" + {"both": "justify", "center": "center",
                                        "right": "right", "left": "left"}.get(jc, jc))
        left = (pp.get("left") or 0.0) + extra_left
        if left:
            css.append(f"margin-left:{left:.1f}pt")
        if pp.get("right"):
            css.append(f"margin-right:{pp['right']:.1f}pt")
        if pp.get("hanging"):
            css.append(f"text-indent:-{pp['hanging']:.1f}pt")
        elif pp.get("firstLine"):
            css.append(f"text-indent:{pp['firstLine']:.1f}pt")
        css.append(f"margin-top:{pp.get('before', 0.0):.1f}pt")
        css.append(f"margin-bottom:{pp.get('after', 0.0):.1f}pt")
        if pp.get("line"):
            if pp.get("lineRule") == "auto":
                css.append(f"line-height:{pp['line']:.3f}")
            else:
                css.append(f"line-height:{pp['line']:.1f}pt")
        for side in ("top", "bottom", "left", "right"):
            if pp.get(f"bdr_{side}"):
                css.append(f"border-{side}:{pp[f'bdr_{side}']}")
        if pp.get("shd"):
            css.append(f"background:{pp['shd']}")
        if pp.get("keepNext"):
            css.append("page-break-after:avoid")
        css.extend(self.run_css(rp))
        return ";".join(css)

    def run_css(self, rp):
        css = []
        if rp.get("font"):
            self.fonts_used.add(rp["font"])
            css.append(f"font-family:'{rp['font']}',serif")
        if rp.get("sz"):
            css.append(f"font-size:{rp['sz']:.1f}pt")
        if rp.get("b") is not None:
            css.append("font-weight:" + ("bold" if rp["b"] else "normal"))
        if rp.get("i") is not None:
            css.append("font-style:" + ("italic" if rp["i"] else "normal"))
        deco = []
        if rp.get("u") and rp["u"] != "none":
            deco.append("underline")
        if rp.get("strike"):
            deco.append("line-through")
        if deco:
            css.append("text-decoration:" + " ".join(deco))
        if rp.get("smallCaps"):
            css.append("font-variant:small-caps")
        if rp.get("color"):
            css.append("color:" + rp["color"])
        if rp.get("highlight") and rp["highlight"] != "none":
            css.append("background:" + rp["highlight"])
        if rp.get("vertAlign") == "superscript":
            css.append("vertical-align:super;font-size:smaller")
        elif rp.get("vertAlign") == "subscript":
            css.append("vertical-align:sub;font-size:smaller")
        return css

    # ---- runs ----
    def tab_stops(self, ppr):
        """Posicoes de tabulacao (pt) e alinhamento, da esquerda para a direita."""
        if ppr is None:
            return []
        tabs = ppr.find(q("tabs"))
        if tabs is None:
            return []
        out = []
        for t in tabs.findall(q("tab")):
            pos = twips(t.get(q("pos")))
            if pos is not None:
                out.append((pos, val(t, "left")))
        return sorted(out)

    def collect_runs(self, p, base_rp):
        """Devolve [(css_key, rp, texto)] com runs iguais fundidos."""
        items = []
        for node in p.iter():
            if node.tag == q("r"):
                rp = dict(base_rp)
                rp.update(run_props(node.find(q("rPr"))))
                text = ""
                for ch in node:
                    if ch.tag == q("t"):
                        text += ch.text or ""
                    elif ch.tag == q("tab"):
                        text += "\t"
                    elif ch.tag in (q("br"), q("cr")):
                        text += "\n"
                    elif ch.tag == q("noBreakHyphen"):
                        text += "‑"
                if text:
                    items.append([tuple(sorted(rp.items())), rp, text])

        # funde runs consecutivos identicos
        merged = []
        for key, rp, text in items:
            if merged and merged[-1][0] == key:
                merged[-1][2] += text
            else:
                merged.append([key, rp, text])

        # remenda {{placeholder}} partido entre runs
        out, i = [], 0
        while i < len(merged):
            key, rp, text = merged[i]
            if text.count("{{") > text.count("}}"):
                j = i + 1
                while j < len(merged) and text.count("{{") > text.count("}}"):
                    text += merged[j][2]
                    j += 1
                out.append([key, rp, text])
                i = j
            else:
                out.append([key, rp, text])
                i += 1
        return out

    def render_runs(self, runs, base_rp):
        parts = []
        for _, rp, text in runs:
            diff = {k: v for k, v in rp.items() if base_rp.get(k) != v}
            css = ";".join(self.run_css(diff))
            t = html.escape(text).replace("\t", "<span style='display:inline-block;width:36pt'></span>")
            t = t.replace("\n", "<br>")
            parts.append(f'<span style="{css}">{t}</span>' if css else t)
        return "".join(parts)

    # ---- paragrafo ----
    @staticmethod
    def _strip_typed(runs):
        """Tira o numero digitado do inicio dos runs. Devolve (rotulo, nivel).

        O Word costuma partir "9.2.1." em varios runs, entao a deteccao roda
        sobre o texto inteiro e depois consome os runs correspondentes.
        """
        full = "".join(r[2] for r in runs)
        m = TYPED_NUM.match(full)
        if not m or not full[m.end():].strip():
            return "", None
        label = m.group(1)
        eat = m.end()
        while eat > 0 and runs:
            if len(runs[0][2]) <= eat:
                eat -= len(runs[0][2])
                runs.pop(0)
            else:
                runs[0][2] = runs[0][2][eat:]
                eat = 0
        return label, label.rstrip(".").count(".")

    def _head(self, p):
        """Propriedades, runs e numeracao do paragrafo."""
        ppr = p.find(q("pPr"))
        pp, rp, sid = self.effective(ppr)
        runs = self.collect_runs(p, rp)

        label, depth = "", None
        numpr = ppr.find(q("numPr")) if ppr is not None else None
        if numpr is not None:
            nid = val(numpr.find(q("numId")))
            ilvl = int(val(numpr.find(q("ilvl")), "0"))
            if nid and nid != "0":
                depth = ilvl
                label, lvl = self.num.label(nid, ilvl)
                if lvl:
                    if "left" not in pp and lvl["left"] is not None:
                        pp["left"] = lvl["left"]
                    if "hanging" not in pp and lvl["hanging"] is not None:
                        pp["hanging"] = lvl["hanging"]

        if p in self.normalize and not label and runs:
            label, depth = self._strip_typed(runs)
        return ppr, pp, rp, sid, runs, label, depth

    def _parts(self, p):
        """Decompoe o paragrafo: propriedades, rotulo, nivel e corpo renderizado."""
        ppr, pp, rp, sid, runs, label, depth = self._head(p)
        body, flex = self._body(ppr, runs, rp)
        return {"pp": pp, "rp": rp, "sid": sid, "label": label,
                "depth": depth, "body": body, "flex": flex}

    def _items(self, p):
        """Como _parts, mas quebra o paragrafo nas quebras de linha internas,
        para que um sub-item digitado depois do <br> ganhe linha propria."""
        ppr, pp, rp, sid, runs, label, depth = self._head(p)
        groups, cur = [], []
        for key, r, text in runs:
            for i, piece in enumerate(text.split("\n")):
                if i:
                    groups.append(cur)
                    cur = []
                if piece:
                    cur.append([key, r, piece])
        groups.append(cur)

        out = []
        for i, g in enumerate(groups):
            lb, dp = (label, depth) if i == 0 else self._strip_typed(g)
            body, flex = self._body(ppr, g, rp)
            if i and not body.strip() and not lb:
                continue
            out.append({"pp": dict(pp), "rp": rp, "sid": sid, "label": lb,
                        "depth": dp, "body": body, "flex": flex})
        return out or [{"pp": pp, "rp": rp, "sid": sid, "label": label,
                        "depth": depth, "body": "", "flex": ""}]

    def _body(self, ppr, runs, rp):
        stops = self.tab_stops(ppr)
        has_tab = any("\t" in t for _, _, t in runs)

        if has_tab and stops:
            # segmenta nos tabs e alinha cada trecho conforme a parada definida
            segments, cur = [], []
            for key, r, text in runs:
                pieces = text.split("\t")
                for i, piece in enumerate(pieces):
                    if i:
                        segments.append(cur)
                        cur = []
                    if piece:
                        cur.append([key, r, piece])
            segments.append(cur)
            # posiciona cada trecho na parada de tabulacao real do Word
            rendered = []
            for i, seg in enumerate(segments):
                inner = self.render_runs(seg, rp) if seg else ""
                if i == 0:
                    rendered.append(f"<span>{inner}</span>")
                    continue
                if i - 1 < len(stops):
                    pos, align = stops[i - 1]
                else:
                    pos, align = (stops[-1][0] if stops else 0.0), "left"
                shift = {"center": "translateX(-50%)",
                         "right": "translateX(-100%)"}.get(align, "")
                tf = f";transform:{shift}" if shift else ""
                rendered.append(
                    f'<span style="position:absolute;left:{pos:.1f}pt;'
                    f'white-space:pre{tf}">{inner}</span>')
            return "".join(rendered), "position:relative;min-height:1.15em"
        return self.render_runs(runs, rp), ""

    def render_p(self, p):
        d = self._parts(p)
        pp, rp, label, body = d["pp"], d["rp"], d["label"], d["body"]

        prefix = ""
        if label:
            # se o rotulo nao couber no recuo pendente, abre espaco em vez de colar
            hang = pp.get("hanging") or 18.0
            need = label_width(label, rp.get("sz") or 11.0) + 3.0
            prefix = (f'<span style="display:inline-block;min-width:'
                      f'{max(hang, need):.1f}pt">{html.escape(label)}</span>')
        if not body and not prefix:
            body = "&nbsp;"

        style = self.para_css(pp, rp)
        if d["flex"]:
            style += ";" + d["flex"]
        sid = d["sid"]
        tag = "h1" if sid == "Title" else ("h2" if sid and sid.startswith("Heading") else "p")
        return f'<{tag} class="p" style="{style}">{prefix}{body}</{tag}>'

    def render_outline(self, paras):
        """Itens numerados como tabela: uma coluna por nivel, texto no resto."""
        cols = len(GRID_COLS)
        rows, last = [], 0
        items = [d for p in paras for d in self._items(p)]
        for d in items:
            pp, rp = d["pp"], d["rp"]
            # dentro da tabela o recuo vem da estrutura; CSS de recuo sai fora
            for k in ("left", "hanging", "firstLine"):
                pp.pop(k, None)
            style = self.para_css(pp, rp)
            if d["flex"]:
                style += ";" + d["flex"]
            body = d["body"] or "&nbsp;"
            gap = '<td class="g"></td>'

            if d["depth"] is None:
                # continuacao: comeca na coluna de texto do item anterior
                pad = min(last + 1, cols - 1)
                cells = gap * pad + (f'<td colspan="{cols - pad}">'
                                     f'<p class="p" style="{style}">{body}</p></td>')
            else:
                lvl = min(d["depth"], cols - 2)
                last = lvl
                cells = (gap * lvl
                         + f'<td class="n"><p class="p" style="{style}">'
                           f'{html.escape(d["label"])}</p></td>'
                         + f'<td colspan="{cols - lvl - 1}">'
                           f'<p class="p" style="{style}">{body}</p></td>')
            rows.append(f"<tr>{cells}</tr>")

        colgroup = "".join(f'<col style="width:{w}">' for w in GRID_COLS)
        return (f'<table class="outline"><colgroup>{colgroup}</colgroup>'
                f'{"".join(rows)}</table>')

    def render_part(self, name):
        """Renderiza header1.xml / footer1.xml."""
        raw = self._read(name)
        if not raw:
            return ""
        return self.render_blocks(ET.fromstring(raw))

    # ---- tabela ----
    def cell_css(self, tc):
        css = ["vertical-align:top", "padding:1.5pt 3pt"]
        tcpr = tc.find(q("tcPr"))
        if tcpr is None:
            return ";".join(css), 1
        span = 1
        gs = tcpr.find(q("gridSpan"))
        if gs is not None:
            span = int(val(gs, "1"))
        tcw = tcpr.find(q("tcW"))
        if tcw is not None and tcw.get(q("type")) == "dxa":
            w = twips(tcw.get(q("w")))
            if w:
                css.append(f"width:{w:.1f}pt")
        borders = tcpr.find(q("tcBorders"))
        if borders is not None:
            for side in ("top", "bottom", "left", "right"):
                b = borders.find(q(side))
                if b is None or val(b) in ("nil", "none"):
                    css.append(f"border-{side}:none")
                else:
                    sz = b.get(q("sz"))
                    w = max(1, round(float(sz) / 8.0)) if sz else 1
                    c = b.get(q("color"), "000000")
                    c = "#000" if c == "auto" else "#" + c
                    css.append(f"border-{side}:{w}px solid {c}")
        shd = tcpr.find(q("shd"))
        if shd is not None:
            f = shd.get(q("fill"))
            if f and f not in ("auto",):
                css.append(f"background:#{f}")
        va = tcpr.find(q("vAlign"))
        if va is not None:
            css.append("vertical-align:" + {"center": "middle"}.get(val(va), val(va)))
        return ";".join(css), span

    def render_tbl(self, tbl):
        out = ['<table class="wt">']
        for tr in tbl.findall(q("tr")):
            out.append("<tr>")
            for tc in tr.findall(q("tc")):
                css, span = self.cell_css(tc)
                sp = f' colspan="{span}"' if span > 1 else ""
                out.append(f'<td{sp} style="{css}">{self.render_blocks(tc)}</td>')
            out.append("</tr>")
        out.append("</table>")
        return "".join(out)

    # ---- pagina ----
    def page_css(self):
        body = self.doc.find(q("body"))
        sect = body.find(q("sectPr"))
        w = h = None
        mar = {"top": 72.0, "bottom": 72.0, "left": 72.0, "right": 72.0}
        if sect is not None:
            pg = sect.find(q("pgSz"))
            if pg is not None:
                w = twips(pg.get(q("w")))
                h = twips(pg.get(q("h")))
            pm = sect.find(q("pgMar"))
            if pm is not None:
                for k in list(mar) + ["header", "footer"]:
                    v = twips(pm.get(q(k)))
                    if v is not None:
                        mar[k] = v
        mar.setdefault("header", 36.0)
        mar.setdefault("footer", 36.0)
        return w, h, mar

    def convert(self):
        # Quadro III mistura lista automatica com numeros digitados, cada um com
        # seu proprio w:ind. Normaliza so esse trecho numa grade unica.
        self.normalized = self.mark_range("CARACTERÍSTICAS DA CÉDULA",
                                          "AVALISTA(S)/INTERVENIENTE(S)")
        content = self.render_blocks(self.doc.find(q("body")))
        header = self.render_part("word/header1.xml")
        footer = self.render_part("word/footer1.xml")

        pw, ph, mar = self.page_css()
        cw = (pw - mar["left"] - mar["right"]) if pw else 468.0
        # o cabecalho ocupa a faixa entre a distancia do header e a margem superior
        hband = max(0.0, mar["top"] - mar["header"])
        fband = max(0.0, mar["bottom"] - mar["footer"])

        return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cédula de Crédito Bancário</title>
<style>
  html {{ background:#e9e9e9; }}
  body {{
    margin:0; padding:24px 12px 60px;
    font-family:'Times New Roman',Times,serif; font-size:11pt;
    line-height:1.15; color:#000;
  }}
  .sheet {{
    width:{cw:.1f}pt;
    margin:0 auto;
    padding:{mar['top']:.1f}pt {mar['right']:.1f}pt {mar['bottom']:.1f}pt {mar['left']:.1f}pt;
    background:#fff;
    box-shadow:0 2px 10px rgba(0,0,0,.18);
    box-sizing:content-box;
  }}
  .p {{ margin:0; font-weight:normal; font-size:inherit; }}
  h1.p, h2.p {{ font-size:inherit; }}
  table.wt {{ border-collapse:collapse; margin:0 0 6pt; }}
  table.wt td {{ border:1px solid #000; }}

  /* itens numerados: alinhamento pela estrutura, nao por recuo.
     Vem depois de .wt de proposito: mesma especificidade, esta vence. */
  /* table-layout:fixed e obrigatorio: os itens do quadro caem em celulas
     diferentes do docx, entao so largura fixa faz as colunas baterem entre elas */
  table.outline {{ border-collapse:collapse; width:100%; margin:0;
                   table-layout:fixed; }}
  table.outline td {{ border:0; padding:0; vertical-align:top; }}
  table.outline td.n {{ white-space:nowrap; padding-right:4pt; }}

  /* thead/tfoot repetem a cada pagina impressa: e assim que o Word
     desenha o cabecalho e o rodape da secao */
  table.pagewrap {{ width:100%; border-collapse:collapse; }}
  table.pagewrap > thead > tr > td,
  table.pagewrap > tbody > tr > td,
  table.pagewrap > tfoot > tr > td {{ padding:0; border:none; }}
  .hdr {{ padding-bottom:{max(0.0, hband - 24):.1f}pt; }}
  .ftr {{ padding-top:{fband:.1f}pt; }}

  @media print {{
    html, body {{ background:#fff; }}
    body {{ padding:0; }}
    .sheet {{ width:auto; margin:0; padding:0; box-shadow:none; }}
    @page {{
      size:{pw:.0f}pt {ph:.0f}pt;
      margin:{mar['header']:.1f}pt {mar['right']:.1f}pt {mar['footer']:.1f}pt {mar['left']:.1f}pt;
    }}
  }}
</style>
</head>
<body>
<div class="sheet">
<table class="pagewrap">
<thead><tr><td><div class="hdr">
{header}
</div></td></tr></thead>
<tbody><tr><td>
{content}
</td></tr></tbody>
<tfoot><tr><td><div class="ftr">
{footer}
</div></td></tr></tfoot>
</table>
</div>
</body>
</html>
"""


if __name__ == "__main__":
    src = sys.argv[1]
    dst = sys.argv[2]
    c = Converter(src)
    out = c.convert()
    with open(dst, "w", encoding="utf-8") as f:
        f.write(out)
    ph = sorted(set(re.findall(r"\{\{\s*([\w.]+)\s*\}\}", out)))
    broken = len(re.findall(r"\{\{[^}]*<", out))
    print(f"OK  {dst}  {len(out)} bytes")
    print(f"pagina: {c.page_css()}")
    print(f"fontes: {sorted(c.fonts_used)}")
    print(f"placeholders ({len(ph)}): {ph}")
    print(f"placeholders quebrados por tag: {broken}")

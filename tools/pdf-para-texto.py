#!/usr/bin/env python3
"""Extrator de texto de PDF em Python puro (sem pypdf/poppler).
Le apenas os content streams das paginas, ignora XObject de imagem.
"""
import re, sys, zlib

def inflate(raw):
    for fn in (lambda d: zlib.decompress(d),
               lambda d: zlib.decompressobj().decompress(d)):
        try:
            return fn(raw)
        except Exception:
            continue
    return None

def objects(data):
    """mapa num -> (dict_bytes, stream_bytes|None)"""
    out = {}
    for m in re.finditer(rb'(?m)^(\d+)\s+(\d+)\s+obj\b', data):
        num = int(m.group(1))
        start = m.end()
        end = data.find(b'endobj', start)
        if end < 0:
            continue
        body = data[start:end]
        sm = re.search(rb'stream\r?\n', body)
        if sm:
            head = body[:sm.start()]
            raw = body[sm.end():]
            raw = re.sub(rb'\s*endstream\s*$', b'', raw)
            out[num] = (head, raw)
        else:
            out[num] = (body, None)
    return out

def content_streams(data):
    """Streams referenciados por /Contents das paginas, na ordem das paginas."""
    objs = objects(data)
    pages = []
    for num, (head, raw) in objs.items():
        if re.search(rb'/Type\s*/Page\b', head) and not re.search(rb'/Type\s*/Pages\b', head):
            m = re.search(rb'/Contents\s+(\d+)\s+\d+\s+R', head)
            if m:
                pages.append((num, int(m.group(1))))
            else:
                m = re.search(rb'/Contents\s*\[(.*?)\]', head, re.S)
                if m:
                    for r in re.finditer(rb'(\d+)\s+\d+\s+R', m.group(1)):
                        pages.append((num, int(r.group(1))))
    if not pages:
        # PDF 1.6+: dicionarios de pagina vivem dentro de /ObjStm.
        # Fallback: todo stream Flate que tem operador de texto e nao e imagem/fonte,
        # em ordem numerica de objeto (que coincide com a ordem das paginas).
        for num, (head, raw) in sorted(objs.items()):
            if raw is None or b'/FlateDecode' not in head:
                continue
            if re.search(rb'/Image|/FontFile|/ObjStm|/XRef|/Metadata', head):
                continue
            dec = inflate(raw)
            if dec and (b' Tj' in dec or b' TJ' in dec or b'BT' in dec):
                pages.append((num, num))
    pages.sort()
    for _pg, ref in pages:
        if ref not in objs:
            continue
        head, raw = objs[ref]
        if raw is None:
            continue
        if re.search(rb'/FlateDecode', head):
            dec = inflate(raw)
            if dec is None:
                continue
            yield dec
        else:
            yield raw

# --- decodificacao de strings PDF ---
ESC = {b'n': b'\n', b'r': b'\r', b't': b'\t', b'b': b'\b', b'f': b'\f',
       b'(': b'(', b')': b')', b'\\': b'\\'}

def pdf_string(b):
    out = bytearray()
    i = 0
    while i < len(b):
        c = b[i:i+1]
        if c == b'\\':
            nx = b[i+1:i+2]
            if nx in ESC:
                out += ESC[nx]; i += 2; continue
            if nx.isdigit():
                oct_ = b[i+1:i+4]
                m = re.match(rb'[0-7]{1,3}', oct_)
                if m:
                    out.append(int(m.group(0), 8) & 0xFF)
                    i += 1 + len(m.group(0)); continue
            if nx in (b'\n', b'\r'):
                i += 2; continue
            out += nx; i += 2; continue
        out += c; i += 1
    # PDF literal strings aqui sao WinAnsi/latin1 na pratica
    return out.decode('cp1252', errors='replace')

def hex_string(b):
    h = re.sub(rb'[^0-9A-Fa-f]', b'', b)
    if len(h) % 2:
        h += b'0'
    raw = bytes.fromhex(h.decode())
    # UTF-16BE se tiver BOM
    if raw[:2] == b'\xfe\xff':
        return raw[2:].decode('utf-16-be', errors='replace')
    return raw.decode('cp1252', errors='replace')

TOKEN = re.compile(rb'''
    \((?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)   # (string)
  | <[0-9A-Fa-f\s]*>                            # <hex>
  | \[|\]
  | -?\d*\.?\d+
  | /[^\s/\[\]<>(){}]+
  | (?:TJ|Tj|Td|TD|T\*|Tm|BT|ET|TL|Tf|'|")
''', re.X)

def extract(data):
    linhas = []
    for pg, cs in enumerate(content_streams(data), 1):
        linhas.append(f'=== PAGINA {pg} ===')
        cur = []
        for m in TOKEN.finditer(cs):
            t = m.group(0)
            if t.startswith(b'('):
                cur.append(pdf_string(t[1:-1]))
            elif t.startswith(b'<') and not t.startswith(b'<<'):
                cur.append(hex_string(t[1:-1]))
            elif t in (b'Td', b'TD', b'T*', b'Tm', b"'", b'"', b'ET', b'BT'):
                s = ''.join(cur).strip()
                if s:
                    linhas.append(s)
                cur = []
        s = ''.join(cur).strip()
        if s:
            linhas.append(s)
    return linhas

if __name__ == '__main__':
    d = open(sys.argv[1], 'rb').read()
    print('\n'.join(extract(d)))

#!/usr/bin/env python3
"""Compara dois textos longos e mostra os trechos que diferem, ignorando ruído.

Normaliza aspas curvas, travessões, espaços não-quebráveis e espaçamento antes
de comparar — sem isso, dois documentos iguais acusam centenas de diferenças
falsas por causa de como o Word e o PDF escrevem os mesmos caracteres.

Uso: python3 comparar-textos.py A.txt B.txt
Feito para: comparar contrato extraído de PDF contra template, versões de CCB.
"""
import re, difflib, unicodedata
from collections import defaultdict

def norm(t):
    t = unicodedata.normalize('NFKC', t)
    for a, b in [('“','"'),('”','"'),('’',"'"),('–','-'),('—','-'),(' ',' ')]:
        t = t.replace(a, b)
    return re.sub(r'\s+', ' ', t).strip()

def blur(t):
    t = re.sub(r'\{\{[^{}]*\}\}', '@', t)
    t = re.sub(r'R\$\s*[\d.,]+', '@', t)
    t = re.sub(r'\d{2}/\d{2}/\d{4}', '@', t)
    t = re.sub(r'[\d.,]*\d[\d.,]*\s*%', '@', t)
    t = re.sub(r'\b\d[\d.,/-]*\b', '@', t)
    t = re.sub(r'[@\s]{2,}', '@ ', t)
    t = unicodedata.normalize('NFD', t)
    t = ''.join(c for c in t if unicodedata.category(c) != 'Mn')
    t = re.sub(r'[^a-zA-Z@ ]', ' ', t)
    return re.sub(r'\s+', ' ', t).strip().lower()

SPLIT = re.compile(r'(?<=[.;:])\s+(?=[A-ZÀ-Ú(\[]|\d)')

def sentences(chunks, minlen=45):
    out = []
    for c in chunks:
        c = norm(c)
        # tira numeracao de item do inicio
        for part in SPLIT.split(c):
            p = re.sub(r'^\(?\d{1,2}(\.\d{1,2})*\.?\)?\s*', '', part).strip()
            if len(p) >= minlen:
                out.append(p)
    return out

def load_pdf():
    ls = []
    for l in open('/tmp/contrato.txt', encoding='utf-8'):
        l = l.strip()
        if not l or l.startswith('=== PAGINA'):
            continue
        ls.append(l)
    # rejunta linhas quebradas por largura de pagina
    paras, buf = [], ''
    for l in ls:
        if buf and not re.search(r'[.;:]$', buf) and buf[-1] not in '.:;':
            buf += ' ' + l
        else:
            if buf:
                paras.append(buf)
            buf = l
    if buf:
        paras.append(buf)
    return paras

def load_tpl():
    return [l.strip() for l in open('/tmp/template.txt', encoding='utf-8') if l.strip()]

A = sentences(load_pdf())   # contrato prod (referencia correta)
B = sentences(load_tpl())   # template kg_boleto

def index(sents):
    idx = defaultdict(set)
    for i, s in enumerate(sents):
        for w in set(blur(s).split()):
            if len(w) > 4:
                idx[w].add(i)
    return idx

def compare(src, dst, label):
    bdst = [blur(x) for x in dst]
    idx = index(dst)
    missing, weak = [], []
    for s in src:
        bs = blur(s)
        cand = set()
        for w in set(bs.split()):
            if len(w) > 4:
                cand |= idx.get(w, set())
        best, bi = 0.0, -1
        for i in cand:
            r = difflib.SequenceMatcher(None, bs, bdst[i]).ratio()
            if r > best:
                best, bi = r, i
        if best < 0.55:
            missing.append((best, s))
        elif best < 0.88:
            weak.append((best, s, dst[bi]))
    return missing, weak

print(f"sentencas contrato(prod): {len(A)}   template(kg_boleto): {len(B)}\n")

m1, w1 = compare(A, B, 'pdf->tpl')
print("=" * 78)
print(f"A) NO CONTRATO E AUSENTE DO TEMPLATE  ({len(m1)})")
print("=" * 78)
for r, s in m1:
    print(f"  - {s[:300]}")

m2, w2 = compare(B, A, 'tpl->pdf')
print()
print("=" * 78)
print(f"B) NO TEMPLATE E AUSENTE DO CONTRATO (clausulas adicionadas)  ({len(m2)})")
print("=" * 78)
for r, s in m2:
    print(f"  + {s[:300]}")

print()
print("=" * 78)
print(f"C) PRESENTES NOS DOIS MAS COM REDACAO DIFERENTE  ({len(w1)})")
print("=" * 78)
for r, a, b in sorted(w1)[:25]:
    print(f"\n  ~ sim={r:.2f}")
    print(f"    CONTRATO: {a[:260]}")
    print(f"    TEMPLATE: {b[:260]}")

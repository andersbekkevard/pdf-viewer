# /// script
# requires-python = ">=3.11"
# dependencies = ["reportlab==5.1.0"]
# ///
"""Generate deterministic public documents. No owner files are read."""
import hashlib
import json
import math
import random
import sys
from pathlib import Path

from reportlab.pdfgen.canvas import Canvas

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
texts = [
    'The coastal station records wind speed, rainfall and temperature every hour.',
    'Measurements from the outer basin differ from those at the sheltered sites.',
    'Each observation is adjusted to the same height above mean sea level.',
    'The table summarizes the difference between the two sampling periods.',
    'The reported interval includes the effect of missing observations.',
    'Repeat measurements allow the seasonal pattern to be estimated.',
    'This example uses a separate set of stations to check the result.',
    'Further details on the sampling sites appear in the following section.',
]
manifest = []
for name, pages, size in [('report', 24, (612, 792)), ('slides', 64, (960, 540)),
                          ('journal', 192, (595, 842)), ('book', 768, (612, 792))]:
    out = root / f'{name}.pdf'
    doc = Canvas(str(out), pagesize=size, invariant=1, pageCompression=1)
    doc.setTitle(f'Observations of the coast - {name}')
    rand = random.Random(347)
    width, height = size
    for n in range(1, pages + 1):
        if (n - 1) % 8 == 0:
            doc.bookmarkPage(f'part{n}')
            doc.addOutlineEntry(f'Field notes from station {n}', f'part{n}')
        doc.setFillColorRGB(.08, .13, .2)
        doc.setFont('Helvetica-Bold', 24 if name == 'slides' else 15)
        doc.drawString(36, height-43, f'Monthly field observations     /     Station {n}')
        doc.setFont('Helvetica', 12)
        doc.drawString(36, height-70, f'Coastal survey record    transect{n:04d}north')
        if name == 'slides':
            for k in range(40):
                v = 40 + rand.uniform(15, 205)
                doc.setFillColorRGB(.15, .45 + .1 * (k % 2), .65)
                doc.rect(36+22*k, 138, 16, v, stroke=0, fill=1)
            doc.setFont('Helvetica', 18)
            doc.drawString(36, 70, rand.choice(texts))
        else:
            doc.setFont('Times-Roman', 10 if name == 'journal' else 11)
            for col in range(2 if name == 'journal' else 1):
                for i in range(24 if name == 'report' else 46):
                    line = rand.choice(texts)
                    if name == 'journal':
                        line = line[:54].rsplit(' ', 1)[0]
                    doc.drawString(36+col*265, height-100-i*14, line)
            if name == 'report':
                for j in range(5):
                    doc.setStrokeColorRGB(.1, .4 + .09*j, .8 - .12*j)
                    path = doc.beginPath()
                    for i in range(250):
                        point = (36+2.1*i, 160+22*j+33*math.sin((i+n+j)*.1)+rand.uniform(-6, 6))
                        (path.moveTo if i == 0 else path.lineTo)(*point)
                    doc.drawPath(path)
        doc.setFont('Helvetica', 9)
        doc.drawString(36, 24, f'Survey series   /   {name}   /   {n} of {pages}')
        doc.showPage()
    doc.save()
    manifest.append({'name': name, 'pages': pages, 'width': width, 'height': height,
                     'sha256': hashlib.sha256(out.read_bytes()).hexdigest()})
(root / 'index.json').write_text(json.dumps(manifest, indent=2)+'\n')

# An untimed quality control. Include long runs beyond the native buffer,
# rotation, non-ASCII, font changes, word gaps and both kinds of PDF links.
edges = root / 'checks'
edges.mkdir(exist_ok=True)
doc = Canvas(str(edges / 'text-cases.pdf'), pagesize=(612, 792), invariant=1, pageCompression=1)
doc.setTitle('Mixed text and annotations')
for i, angle in enumerate((0, 90, 180, 270)):
    doc.setPageRotation(angle)
    doc.bookmarkPage(f'p{i}')
    doc.setFont('Helvetica-Bold', 24)
    doc.drawString(42, 500, 'Høyt over Oslo / Niño — Québec')
    doc.setFont('Helvetica', 12)
    doc.drawString(42, 465, 'A short line, with spaces     and punctuation.')
    doc.drawString(42, 427, 'Fifty')
    doc.drawString(215, 427, 'separate')
    doc.drawString(427, 427, 'fields')
    doc.setFont('Courier-BoldOblique', .7)
    doc.drawString(35, 400, '0123456789' * 110)
    doc.setFont('Times-Italic', 13)
    doc.saveState()
    doc.translate(65, 200)
    doc.rotate(23)
    doc.drawString(0, 0, 'A slanted annotation is still a line.')
    doc.restoreState()
    doc.setFillColorRGB(.13, .64, .38)
    doc.circle(280, 230, 45, stroke=0, fill=1)
    doc.setFillColorRGB(.18, .22, .86)
    doc.drawString(42, 105, 'Visit Example')
    doc.drawString(42, 75, 'First page')
    doc.linkURL('https://example.org/notes?a=1&b=2', (40, 103, 150, 120), relative=0)
    doc.linkRect('', 'p0', (40, 73, 125, 90))
    doc.showPage()
doc.save()

# Page-size changes immediately before and after the layout boundaries.
# Kept out of index.json so the timed corpus is unchanged.
doc = Canvas(str(edges / 'mixed.pdf'), invariant=1, pageCompression=1)
doc.setTitle('Survey notes and folded maps')
for n in range(1, 148):
    width, height = ((970.5, 521.75) if n in (17, 18, 61, 129) else
                     (595.28, 841.89) if 43 <= n <= 91 else (612, 792))
    doc.setPageSize((width, height))
    doc.setFont('Helvetica', 14)
    doc.drawString(36, height - 48, f'Station transect{n:04d}north')
    doc.drawString(36, height - 78, f'Survey record {n}')
    doc.drawString(36, 24, f'End of sheet {n}')
    doc.showPage()
doc.save()

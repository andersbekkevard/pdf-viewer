"""Synthetic selection/order cases. No private document content."""
import sys
from pathlib import Path

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

c = canvas.Canvas(sys.argv[1], pagesize=(600, 780))
for columns in (1, 2, 3):
    c.setFont('Helvetica', 11)
    # Deliberately interleaved stream order; each column is read to its end.
    for row in range(8):
        for col in range(columns):
            c.drawString(50 + col * (500 / columns), 700 - row * 38 - col * 13,
                         f'C{col+1}R{row+1} ordinary text')
    c.drawString(50, 300, 'Paragraph after a figure.')
    c.drawString(50, 350, 'Figure caption.')
    c.drawString(50, 80, 'Footnote at the bottom.')
    c.saveState(); c.translate(18, 200); c.rotate(90)
    c.drawString(0, 0, 'Rotated margin stamp'); c.restoreState()
    c.showPage()
c.setFont('Helvetica', 11)
for row in range(6):
    c.drawString(50, 700-row*22, f'Table row {row} left')
    c.drawString(310, 700-row*22, f'right cell {row}')
c.drawString(50, 500, 'hyphen-'); c.drawString(50, 478, 'ated unchanged')
c.showPage()
font = next((p for p in (
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
) if Path(p).is_file()), None)
if font is None:
    raise RuntimeError('RTL selection fixture needs Arial or DejaVu Sans')
pdfmetrics.registerFont(TTFont('SelectionRTL', font))
c.setFont('SelectionRTL', 12)
c.drawString(300, 620, 'שלום עולם')
c.drawString(300, 700, 'טקסט לבחירה')
c.showPage()
# Slanted text: a watermark over the lines, drawn last, and a chart's labels.
c.setFont('Helvetica', 11)
for row in range(12):
    c.drawString(50, 720 - row * 20, f'S{row+1:02d} a line of ordinary text that runs across the page')
c.drawString(50, 480, 'S13 short line.')
c.drawString(50, 180, 'Caption under the chart.')
def slanted(x, y, angle, text, size=11):
    c.saveState(); c.translate(x, y); c.rotate(angle); c.setFont('Helvetica', size)
    c.drawString(0, 0, text); c.restoreState()
slanted(100, 260, 90, 'Accuracy in percent')
for i, name in enumerate(('First method', 'Second method', 'Third method')):
    slanted(180 + i * 90, 250, -45, name)
slanted(120, 480, 50, 'DRAFT', 90)
c.showPage()
for page in (7, 8):   # two columns, for the gap between two pages
    c.setFont('Helvetica', 11)
    for x, col in ((50, 'a'), (320, 'b')):
        for row in range(34):
            c.drawString(x, 720 - row * 20, f'N{page}{col}{row+1:02d} words in a narrow column')
    c.showPage()
for row in range(14):
    slanted(100 + row * 25, 100, 90, f'side row {row+1:02d} with words and 3.14')
c.showPage(); c.save()

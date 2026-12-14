#!/bin/sh
# Run inside the official image as its default user.
set -eu
test "$(id -un)" = node
test ! -w /app
test "$EMF_PLUS_DISABLE" = 1
test "$(stat -c '%U:%a' "$YUNET_MODEL_PATH")" = root:644
test ! -w "$YUNET_MODEL_PATH"
test ! -w "$(dirname "$YUNET_MODEL_PATH")"
command -v eot2ttf
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export HOME="$work"
cd "$work"
libreoffice --headless --version
pdftoppm -v
"$CHROMIUM_PATH" --version
cat > clipped.svg <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="32">
  <clipPath id="left"><rect width="80" height="32"/></clipPath>
  <g clip-path="url(#left)">
    <rect width="100" height="32" fill="white"/>
    <text x="4" y="24" font-family="DejaVu Sans" font-size="20">Åäö</text>
  </g>
</svg>
SVG
resvg clipped.svg clipped.png
python3 - <<'PY'
import os
import ssl
import altair as alt
import cairosvg, cv2, docx, openpyxl, pypdf
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import vl_convert as vl
from fontTools.ttLib import TTFont
from matplotlib.font_manager import findfont
from PIL import Image
from pptx import Presentation
from playwright.sync_api import sync_playwright

assert ssl.create_default_context().get_ca_certs()
with Image.open("clipped.png") as image:
    assert image.getbbox() == (0, 0, 80, 32)
    assert image.crop((0, 0, 80, 32)).convert("L").getextrema() == (0, 255)
detector = cv2.FaceDetectorYN.create(os.environ["YUNET_MODEL_PATH"], "", (320, 320))
status, faces = detector.detect(np.zeros((320, 320, 3), dtype=np.uint8))
assert status and faces is None

with TTFont(findfont("DejaVu Sans")) as font:
    assert "name" in font
data = pd.DataFrame({"value": np.arange(3)})
spec = alt.Chart(data.reset_index()).mark_bar().encode(x="index:O", y="value:Q").to_dict()
assert "<svg" in vl.vegalite_to_svg(spec)
assert vl.vegalite_to_png(spec).startswith(b"\x89PNG\r\n\x1a\n")
data.to_excel("values.xlsx", index=False, engine="openpyxl")
assert openpyxl.load_workbook("values.xlsx").active["A4"].value == 2
data.plot(legend=False)
plt.savefig("chart.svg")
cairosvg.svg2png(url="chart.svg", write_to="chart.png")

text = "åäöÅÄÖ æøÆØ üß"
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = text
deck.save("example.pptx")
document = docx.Document()
document.add_paragraph(text)
document.save("document.docx")
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ["CHROMIUM_PATH"])
    page = browser.new_page()
    page.set_content("<title>Python</title>")
    assert page.title() == "Python"
    assert page.screenshot().startswith(b"\x89PNG")
    browser.close()
PY
libreoffice --headless "-env:UserInstallation=file://$work/profile" --convert-to pdf example.pptx document.docx
for pdf in example.pdf document.pdf; do
    pdftotext -enc UTF-8 "$pdf" - | grep -F 'åäöÅÄÖ æøÆØ üß'
done
qpdf --check example.pdf
gs -q -dBATCH -dNOPAUSE -sDEVICE=nullpage example.pdf
pdftoppm -png -singlefile example.pdf slide
rsvg-convert chart.svg -o preview.png
montage slide.png chart.png preview.png -tile 3x1 -geometry 240x180+4+4 sheet.png
python3 -c 'from PIL import Image; Image.open("sheet.png").verify()'
file --mime-type -b sheet.png | grep -qx image/png
zip -q output.zip sheet.png values.xlsx
unzip -t output.zip
node <<'JS'
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent("<title>Node</title>");
    require("node:assert/strict").equal(await page.title(), "Node");
  } finally {
    await browser.close();
  }
})();
JS
ls -l example.pptx example.pdf slide.png

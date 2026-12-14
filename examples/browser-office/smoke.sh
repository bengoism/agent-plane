#!/bin/sh
# Run inside the official image as its default user.
set -eu
test "$(id -un)" = node
test ! -w /app
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export HOME="$work"
cd "$work"
libreoffice --headless --version
pdftoppm -v
"$CHROMIUM_PATH" --version
python3 - <<'PY'
import os
import cairosvg, docx, openpyxl, PIL, pypdf
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from fontTools.ttLib import TTFont
from matplotlib.font_manager import findfont
from pptx import Presentation
from playwright.sync_api import sync_playwright

with TTFont(findfont("DejaVu Sans")) as font:
    assert "name" in font
data = pd.DataFrame({"value": np.arange(3)})
data.to_excel("values.xlsx", index=False, engine="openpyxl")
assert openpyxl.load_workbook("values.xlsx").active["A4"].value == 2
data.plot(legend=False)
plt.savefig("chart.svg")
cairosvg.svg2png(url="chart.svg", write_to="chart.png")

deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = "Office smoke test"
deck.save("example.pptx")
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ["CHROMIUM_PATH"])
    page = browser.new_page()
    page.set_content("<title>Python</title>")
    assert page.title() == "Python"
    browser.close()
PY
libreoffice --headless "-env:UserInstallation=file://$work/profile" --convert-to pdf example.pptx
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

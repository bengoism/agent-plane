#!/bin/sh
# Run inside the official image as its default user.
set -eu
test "$(id -un)" = node
test ! -w /app
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
libreoffice --headless --version
pdftoppm -v
"$CHROMIUM_PATH" --version
python3 - <<'PY'
import os
import docx, PIL, pypdf
from pptx import Presentation
from playwright.sync_api import sync_playwright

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
pdftoppm -png -singlefile example.pdf slide
python3 -c 'from PIL import Image; Image.open("slide.png").verify()'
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

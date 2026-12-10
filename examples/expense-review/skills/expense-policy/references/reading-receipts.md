# Reading receipts

- Text receipts and CSV exports can be read directly.
- PDFs can't be read with the read tool; you'd get the raw file. The sandbox has `python3` (standard library only, no pip) and
  no `pdftotext`. A PDF's text is in its content streams, usually Flate-compressed: inflate each stream between `stream` and
  `endstream` with `zlib.decompress` and read the strings drawn with `Tj`.
- A hotel folio lists each night separately: the nightly rate, then taxes and extras (minibar, bar, films) as their own rows. Split them into lines by category.
- Amounts in Europe may use a decimal comma: 1.234,50 EUR is 1234.50.

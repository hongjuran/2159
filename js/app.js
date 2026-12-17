(() => {
  const TEXT_EXTENSIONS = ["txt", "csv", "tsv", "log", "json", "md"];
  const EXCEL_EXTENSIONS = ["xlsx", "xls"];
  const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "bmp", "webp"];
  const PDF_EXTENSIONS = ["pdf"];
  const ALL_EXTENSIONS = [...TEXT_EXTENSIONS, ...EXCEL_EXTENSIONS, ...IMAGE_EXTENSIONS, ...PDF_EXTENSIONS];

  // Tesseract's accuracy (and even its ability to complete at all) is
  // tuned around a particular resolution range, not "more pixels is
  // always better". A page rendered far above that — e.g. a 300dpi scan
  // multiplied by a further fixed render scale — can make Tesseract's
  // LSTM line recognizer fail outright ("Image too small to scale!!" /
  // "Line cannot be recognized!!" on regions it mis-segments), silently
  // returning zero text for that page. Rather than a fixed render scale,
  // target a pixel budget (~2.2MP) that reads high-res scans reliably,
  // scaling oversized sources down and low-res ones up to land near it.
  //
  // No single size works for every page, though: on a real mixed
  // document, a 72dpi page misread 3 of 12 rows at ~2.2MP but read all
  // 12 at 3x, while a 300dpi page read 10/10 at ~2.2MP and 0/10 at
  // ~4.5MP. So a page that had to be upscaled also gets a second OCR
  // pass at OCR_MAX_SCALE, and the two passes' matches are combined
  // (see ocrRedactionBoxes).
  const OCR_TARGET_PIXELS = 2_200_000;
  const OCR_MIN_SCALE = 0.4;
  const OCR_MAX_SCALE = 3;

  function computeOcrScale(nativeWidth, nativeHeight) {
    const nativePixels = nativeWidth * nativeHeight;
    if (!nativePixels) return 1;
    const scale = Math.sqrt(OCR_TARGET_PIXELS / nativePixels);
    return Math.min(Math.max(scale, OCR_MIN_SCALE), OCR_MAX_SCALE);
  }

  const REDACTION_PADDING = 4;

  const DOWNLOAD_ICON_SVG =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3 7.5a1.5 1.5 0 0 1 1.5-1.5h4l1.7 2H19.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-10Z" />' +
    "</svg>";

  // Matches a Korean resident registration number: 6-digit birth date,
  // optional separator (a dash with up to a few spaces on either side —
  // scanned/OCR'd forms often print "721219 - 1328111"), then a 7-digit
  // block whose first digit is 1-8 (gender/century code). Digit
  // boundaries on both sides keep it from matching the middle of a
  // longer number.
  const RRN_REGEX = /(?<!\d)(\d{6})([ \t]{0,3}-?[ \t]{0,3})([1-8])\d{6}(?!\d)/g;

  const dropZone = document.getElementById("dropZone");
  const fileInput = document.getElementById("fileInput");
  const browseBtn = document.getElementById("browseBtn");
  const fileNameList = document.getElementById("fileNameList");
  const encodingSelect = document.getElementById("encodingSelect");
  const maskStyleSelect = document.getElementById("maskStyleSelect");
  const stampToggle = document.getElementById("stampToggle");
  const stampToggleState = document.getElementById("stampToggleState");
  const runBtn = document.getElementById("runBtn");
  const progressText = document.getElementById("progressText");

  const resultsSection = document.getElementById("resultsSection");
  const resultsHeader = document.getElementById("resultsHeader");
  const resultSummaryAll = document.getElementById("resultSummaryAll");
  const downloadAllBtn = document.getElementById("downloadAllBtn");
  const resultsList = document.getElementById("resultsList");

  const errorPanel = document.getElementById("errorPanel");
  const errorText = document.getElementById("errorText");

  const memoToggleBtn = document.getElementById("memoToggleBtn");
  const memoBoards = document.getElementById("memoBoards");

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "js/pdf.worker.min.js";
  }

  let selectedFiles = [];
  let successfulResults = []; // [{ blob, filename }] for files masked without error
  let ocrWorkerPromise = null;
  let fileProgressLabel = "";

  function getExtension(name) {
    const idx = name.lastIndexOf(".");
    return idx === -1 ? "" : name.slice(idx + 1).toLowerCase();
  }

  function fileKind(ext) {
    if (EXCEL_EXTENSIONS.includes(ext)) return "excel";
    if (IMAGE_EXTENSIONS.includes(ext)) return "image";
    if (PDF_EXTENSIONS.includes(ext)) return "pdf";
    if (TEXT_EXTENSIONS.includes(ext)) return "text";
    return null;
  }

  function maskText(text) {
    const fill = maskStyleSelect.value === "block" ? "█".repeat(6) : "*".repeat(6);
    let count = 0;
    const masked = text.replace(RRN_REGEX, (_match, front, sep, genderDigit) => {
      count += 1;
      return `${front}${sep}${genderDigit}${fill}`;
    });
    return { masked, count };
  }

  // Finds every RRN match inside a run of text and returns the character
  // offsets of only the part that should be masked (the trailing 6
  // digits, after the birth date + separator + gender digit that stay
  // visible), used both for plain-text replacement and for locating the
  // matching region inside an OCR word / PDF text item for redaction.
  function findMatchRanges(text) {
    const matches = [];
    const re = new RegExp(RRN_REGEX.source, "g");
    let m = re.exec(text);
    while (m) {
      const maskStart = m.index + m[1].length + m[2].length + m[3].length;
      matches.push({ start: maskStart, end: m.index + m[0].length });
      m = re.exec(text);
    }
    return matches;
  }

  // OCR on blurry/low-res scans swaps digits for look-alike characters
  // ("G41009-1011716" for 641009-...). Mapping is one char to one char so
  // match offsets still line up with the original word boxes.
  const LOOKALIKE_DIGITS = {
    O: "0", o: "0", D: "0", Q: "0",
    I: "1", l: "1", i: "1", "|": "1", "ㅣ": "1",
    Z: "2", z: "2",
    S: "5", s: "5",
    G: "6", b: "6",
    B: "8",
    g: "9", q: "9",
  };
  const LOOKALIKE_MIN_REAL_DIGITS = 9;

  function normalizeLookalikes(text) {
    let out = "";
    for (const ch of text) out += LOOKALIKE_DIGITS[ch] || ch;
    return out;
  }

  // Exact match first; only fall back to look-alike substitution when the
  // text is already mostly digits, so ordinary words can't turn into a
  // false "number" by coincidence.
  function findMatchRangesOcr(text) {
    const direct = findMatchRanges(text);
    if (direct.length > 0) return direct;
    const realDigits = (text.match(/\d/g) || []).length;
    if (realDigits < LOOKALIKE_MIN_REAL_DIGITS) return direct;
    const normalized = normalizeLookalikes(text);
    const lookalike = findMatchRanges(normalized);
    if (lookalike.length > 0) return lookalike;
    return findBorderGluedRanges(normalized);
  }

  // A table's vertical rule touching a number is often read as part of
  // it: "|950825-1348219" comes back as "1950825-1348219", which has 7
  // digits before the dash and so fails the RRN pattern. As a last
  // resort, allow exactly one stray rule-like character glued to the
  // start or end of a token. Runs on look-alike-normalized text (where
  // | l I i ㅣ are already "1"); a dash is required so a genuinely
  // longer run of digits can't match.
  const RULE_CHAR = "[1!\\[\\]]";
  const RRN_RULE_LEAD_REGEX = new RegExp(
    `(?<!\\S)${RULE_CHAR}(\\d{6})([ \\t]{0,3}-[ \\t]{0,3})([1-8])\\d{6}(?!\\d)`,
    "g"
  );
  const RRN_RULE_TRAIL_REGEX = new RegExp(
    `(?<!\\d)(\\d{6})([ \\t]{0,3}-[ \\t]{0,3})([1-8])\\d{6}${RULE_CHAR}(?!\\S)`,
    "g"
  );

  function findBorderGluedRanges(text) {
    const ranges = [];
    [
      [RRN_RULE_LEAD_REGEX, 1],
      [RRN_RULE_TRAIL_REGEX, 0],
    ].forEach(([regex, lead]) => {
      const re = new RegExp(regex.source, "g");
      let m = re.exec(text);
      while (m) {
        const start = m.index + lead + m[1].length + m[2].length + m[3].length;
        ranges.push({ start, end: start + 6 });
        m = re.exec(text);
      }
    });
    return ranges;
  }

  function interpolateBBox(bbox, textLength, start, end) {
    const len = textLength || 1;
    const width = bbox.x1 - bbox.x0;
    return {
      x0: bbox.x0 + (width * start) / len,
      x1: bbox.x0 + (width * end) / len,
      y0: bbox.y0,
      y1: bbox.y1,
    };
  }

  function unionBBox(a, b) {
    return {
      x0: Math.min(a.x0, b.x0),
      x1: Math.max(a.x1, b.x1),
      y0: Math.min(a.y0, b.y0),
      y1: Math.max(a.y1, b.y1),
    };
  }

  // Shared matcher for both OCR word boxes and PDF text-layer boxes.
  // `lines` is an array of { words: [{ text, bbox }] } grouped by row.
  // OCR (and PDFs with printed "721219 - 1328111" style spacing) often
  // splits a number across 2-3 tokens ("721219", "-", "1328111"), so
  // this tries joining windows of 3, then 2, then 1 word. A match found
  // in a window only boxes (and consumes) the specific word(s) whose
  // character range actually overlaps the masked portion of the match —
  // never the whole window — so an unrelated neighboring word (e.g. a
  // name in the next table cell) never gets pulled into the redaction
  // box just because it happened to sit in the same window as a number.
  function findRedactionBoxes(lines) {
    const boxes = [];
    lines.forEach((line) => {
      const words = (line.words || []).filter((w) => w.text && w.text.trim().length > 0);
      const consumed = new Set();

      for (let windowSize = 3; windowSize >= 1; windowSize -= 1) {
        for (let i = 0; i <= words.length - windowSize; i += 1) {
          const idxs = Array.from({ length: windowSize }, (_, k) => i + k);
          if (idxs.some((idx) => consumed.has(idx))) continue;

          let offset = 0;
          const wordOffsets = [];
          idxs.forEach((idx, k) => {
            if (k > 0) offset += 1; // the joining space
            wordOffsets[idx] = offset;
            offset += words[idx].text.length;
          });
          const joined = idxs.map((idx) => words[idx].text).join(" ");
          const ranges = findMatchRangesOcr(joined);
          if (ranges.length === 0) continue;

          ranges.forEach((r) => {
            const wordBoxes = [];
            const contributing = [];
            idxs.forEach((idx) => {
              const wStart = wordOffsets[idx];
              const wEnd = wStart + words[idx].text.length;
              const overlapStart = Math.max(wStart, r.start);
              const overlapEnd = Math.min(wEnd, r.end);
              if (overlapStart >= overlapEnd) return;
              wordBoxes.push(
                interpolateBBox(words[idx].bbox, words[idx].text.length, overlapStart - wStart, overlapEnd - wStart)
              );
              contributing.push(idx);
            });
            if (wordBoxes.length > 0) {
              boxes.push(wordBoxes.reduce(unionBBox));
              contributing.forEach((idx) => consumed.add(idx));
            }
          });
        }
      }
    });
    return boxes;
  }

  const OCR_SECOND_PASS_PIXELS = 4_600_000;

  function scaleBox(b, f) {
    return { x0: b.x0 * f, y0: b.y0 * f, x1: b.x1 * f, y1: b.y1 * f };
  }

  function boxesOverlap(a, b) {
    return Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);
  }

  // OCRs a page/image via renderAt(scale) -> canvas and returns redaction
  // boxes in base units (scale 1), plus the primary-pass canvas, scale
  // and OCR lines for callers that draw on it / run the handwriting
  // fallback. Pages that had to be upscaled get a second, larger pass
  // whose extra matches are merged in; a failed second pass just adds
  // nothing, so it can only catch more, never lose what the first found.
  async function ocrRedactionBoxes(renderAt, baseWidth, baseHeight, progressPrefix) {
    const worker = await getOcrWorker();
    const scale = computeOcrScale(baseWidth, baseHeight);
    const canvas = await renderAt(scale);
    setProgress(`${progressPrefix}문자 인식 중...`);
    const { data } = await worker.recognize(canvas);
    const lines = data.lines || [];
    const boxes = findRedactionBoxes(lines).map((b) => scaleBox(b, 1 / scale));

    const addBoxes = (more) =>
      more.forEach((b) => {
        if (!boxes.some((a) => boxesOverlap(a, b))) boxes.push(b);
      });

    const hiScale = Math.min(OCR_MAX_SCALE, Math.sqrt(OCR_SECOND_PASS_PIXELS / (baseWidth * baseHeight)));
    let hiCanvas = null;
    if (scale > 1 && hiScale > scale * 1.2) {
      setProgress(`${progressPrefix}정밀 재확인 중...`);
      hiCanvas = await renderAt(hiScale);
      const hi = await worker.recognize(hiCanvas);
      addBoxes(findRedactionBoxes(hi.data.lines || []).map((b) => scaleBox(b, 1 / hiScale)));
    }

    const stamps = isStampMaskingOn() ? findStampRegions(canvas).map((r) => scaleBox(r, 1 / scale)) : [];
    if (stamps.length > 0) {
      setProgress(`${progressPrefix}도장 아래 번호 확인 중...`);
      const stampScale = Math.max(scale, hiScale);
      const stampCanvas = hiCanvas || (stampScale === scale ? canvas : await renderAt(stampScale));
      addBoxes(await ocrUnderStamps(worker, stampCanvas, stampScale, stamps));
    }

    return { boxes, canvas, scale, lines };
  }

  // Red seal stamps (도장) are often pressed right over a printed number,
  // e.g. a representative's "강주선 / 660212-2154916" with the seal on
  // top, and the red ink makes OCR misread it. For each red blob that is
  // shaped like a stamp, crop a band around it, drop the red ink by
  // keeping only the red channel (red ink -> white, black print stays
  // black), and OCR that band alone with PSM 6 (a uniform text block).
  // Measured on a real form: stamp-sized bands read the number correctly
  // while a full-page-width band did not, so a couple of band widths
  // (in stamp widths, left/right of the stamp) are tried and merged.
  const STAMP_MIN_SIZE_RATIO = 0.03; // of page width, both sides
  const STAMP_MAX_HEIGHT_RATIO = 0.2; // of page height; larger red areas are printed form, not a seal
  const STAMP_MAX_PER_PAGE = 6;
  const STAMP_BANDS = [
    [4, 2],
    [6, 3],
  ];
  const STAMP_CELL = 4;

  function isRedInk(r, g, b) {
    return r > 120 && r - g > 50 && r - b > 40;
  }

  // Returns stamp-like red blobs as boxes in the canvas's pixel units.
  function findStampRegions(canvas) {
    const W = canvas.width;
    const H = canvas.height;
    const px = canvas.getContext("2d").getImageData(0, 0, W, H).data;
    const gw = Math.ceil(W / STAMP_CELL);
    const gh = Math.ceil(H / STAMP_CELL);
    const counts = new Uint16Array(gw * gh);
    for (let y = 0; y < H; y += 1) {
      const row = ((y / STAMP_CELL) | 0) * gw;
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        if (isRedInk(px[i], px[i + 1], px[i + 2])) counts[row + ((x / STAMP_CELL) | 0)] += 1;
      }
    }

    // Connected components over red cells, bridging gaps of up to 2
    // cells so a seal's thin strokes join into one blob.
    const seen = new Uint8Array(gw * gh);
    const regions = [];
    for (let start = 0; start < counts.length; start += 1) {
      if (counts[start] < 2 || seen[start]) continue;
      seen[start] = 1;
      const stack = [start];
      let x0 = gw;
      let y0 = gh;
      let x1 = 0;
      let y1 = 0;
      while (stack.length > 0) {
        const c = stack.pop();
        const cx = c % gw;
        const cy = (c / gw) | 0;
        x0 = Math.min(x0, cx);
        x1 = Math.max(x1, cx);
        y0 = Math.min(y0, cy);
        y1 = Math.max(y1, cy);
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            const n = ny * gw + nx;
            if (counts[n] >= 2 && !seen[n]) {
              seen[n] = 1;
              stack.push(n);
            }
          }
        }
      }
      const box = {
        x0: x0 * STAMP_CELL,
        y0: y0 * STAMP_CELL,
        x1: (x1 + 1) * STAMP_CELL,
        y1: (y1 + 1) * STAMP_CELL,
      };
      const w = box.x1 - box.x0;
      const h = box.y1 - box.y0;
      if (w >= W * STAMP_MIN_SIZE_RATIO && h >= W * STAMP_MIN_SIZE_RATIO && h <= H * STAMP_MAX_HEIGHT_RATIO) {
        regions.push(box);
      }
    }
    return regions
      .sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0))
      .slice(0, STAMP_MAX_PER_PAGE);
  }

  // `stamps` are in base units; returns redaction boxes in base units.
  async function ocrUnderStamps(worker, source, sourceScale, stamps) {
    const found = [];
    await worker.setParameters({ tessedit_pageseg_mode: "6" });
    try {
      for (const stamp of stamps) {
        const s = scaleBox(stamp, sourceScale);
        const sw = s.x1 - s.x0;
        const padY = (s.y1 - s.y0) * 0.2;
        for (const [left, right] of STAMP_BANDS) {
          const bx0 = Math.max(0, Math.round(s.x0 - sw * left));
          const bx1 = Math.min(source.width, Math.round(s.x1 + sw * right));
          const by0 = Math.max(0, Math.round(s.y0 - padY));
          const by1 = Math.min(source.height, Math.round(s.y1 + padY));
          if (bx1 <= bx0 || by1 <= by0) continue;
          const band = document.createElement("canvas");
          band.width = bx1 - bx0;
          band.height = by1 - by0;
          const bctx = band.getContext("2d");
          bctx.drawImage(source, bx0, by0, band.width, band.height, 0, 0, band.width, band.height);
          const img = bctx.getImageData(0, 0, band.width, band.height);
          const d = img.data;
          for (let i = 0; i < d.length; i += 4) {
            d[i + 1] = d[i];
            d[i + 2] = d[i];
          }
          bctx.putImageData(img, 0, 0);
          const { data } = await worker.recognize(band);
          findRedactionBoxes(data.lines || []).forEach((b) => {
            const shifted = { x0: b.x0 + bx0, y0: b.y0 + by0, x1: b.x1 + bx0, y1: b.y1 + by0 };
            const base = scaleBox(shifted, 1 / sourceScale);
            if (!found.some((a) => boxesOverlap(a, base))) found.push(base);
          });
        }
      }
    } finally {
      await worker.setParameters({ tessedit_pageseg_mode: "3" });
    }
    return found;
  }

  function drawRedactionBox(ctx, bbox) {
    ctx.fillStyle = "#000000";
    const x = bbox.x0 - REDACTION_PADDING;
    const y = bbox.y0 - REDACTION_PADDING;
    const w = bbox.x1 - bbox.x0 + REDACTION_PADDING * 2;
    const h = bbox.y1 - bbox.y0 + REDACTION_PADDING * 2;
    ctx.fillRect(x, y, w, h);
  }

  // --- Handwritten-digit fallback ---
  //
  // Tesseract is a printed-text engine; it finds nothing where an RRN was
  // handwritten. This looks for a printed "주민등록번호"-ish label that
  // Tesseract DID read but with no matching digit sequence next to it
  // (a strong signal the value itself is handwritten), then hands the
  // region to the right of that label to js/digit-ocr's isolated-digit
  // classifier. Confidence is inherently lower than printed-text
  // detection, so results are tagged `handwritten: true` for the UI to
  // flag as needing manual verification.
  const LABEL_BIGRAMS = ["주민", "민등", "등록", "록번", "번호"];
  const HANDWRITING_MIN_CONFIDENCE = 0.75;

  function looksLikeRrnLabel(text) {
    const compact = text.replace(/\s+/g, "");
    let hits = 0;
    LABEL_BIGRAMS.forEach((bg) => {
      if (compact.includes(bg)) hits += 1;
    });
    return hits >= 2;
  }

  async function scanLinesForHandwriting(canvas, lines) {
    const results = [];

    for (const line of lines) {
      const words = (line.words || []).filter((w) => w.text && w.text.trim().length > 0);
      if (words.length === 0) continue;

      const lineText = words.map((w) => w.text).join("");
      if (!looksLikeRrnLabel(lineText)) continue;

      const joined = words.map((w) => w.text).join(" ");
      if (findMatchRangesOcr(joined).length > 0) continue; // already handled as printed text

      // A handwritten value sitting right after the label often gets
      // dragged into the same OCR "line" as garbled pseudo-words (OCR's
      // best/failed guess at the handwriting). Anchor on the last word
      // that's actually part of the printed label (Hangul, or label
      // punctuation like ":") rather than the line's last word, so that
      // garbage doesn't get mistaken for the label's own end and shrink
      // the search region down to almost nothing.
      const labelWords = [];
      for (const w of words) {
        if (/[가-힣:：]/.test(w.text)) {
          labelWords.push(w);
        } else {
          break;
        }
      }
      if (labelWords.length === 0) continue;
      const lastWord = labelWords[labelWords.length - 1];

      const lineHeight = Math.max(...words.map((w) => w.bbox.y1 - w.bbox.y0));
      const region = {
        x0: lastWord.bbox.x1 + 4,
        y0: Math.min(...words.map((w) => w.bbox.y0)) - lineHeight * 0.3,
        x1: Math.min(canvas.width, lastWord.bbox.x1 + lineHeight * 16),
        y1: Math.max(...words.map((w) => w.bbox.y1)) + lineHeight * 0.3,
      };
      if (region.x1 <= region.x0) continue;

      // eslint-disable-next-line no-await-in-loop
      const detected = await window.DigitOCR.recognizeDigitsInRegion(canvas, region);
      if (!detected || detected.avgConfidence < HANDWRITING_MIN_CONFIDENCE) continue;

      const ranges = findMatchRanges(detected.text);
      ranges.forEach((r) => {
        const maskBoxes = detected.boxes.slice(r.start, r.end);
        if (maskBoxes.length === 0) return;
        results.push({
          box: maskBoxes.reduce(unionBBox),
          confidence: detected.avgConfidence,
        });
      });
    }

    return results;
  }

  // The main OCR pass uses PSM 3 (AUTO), which is what reliably reads
  // dense real-world forms full of printed tables (verified against
  // actual scanned documents). But a page that's almost entirely blank
  // apart from a label and a handwritten value trips up PSM 3's layout
  // analysis — PSM 6 (SINGLE_BLOCK) reads that sparse case correctly
  // instead. Rather than picking one PSM and accepting the other's
  // failure mode, only pay for a second OCR pass when the first one
  // found nothing to work with.
  async function findHandwrittenBoxes(canvas, primaryLines) {
    if (!window.DigitOCR) return [];

    const primaryResults = await scanLinesForHandwriting(canvas, primaryLines);
    if (primaryResults.length > 0) return primaryResults;

    const totalChars = primaryLines.reduce((sum, l) => sum + (l.text || "").length, 0);
    if (totalChars > 40) return primaryResults; // page already has plenty of recognized text

    const worker = await getOcrWorker();
    await worker.setParameters({ tessedit_pageseg_mode: "6" });
    const { data } = await worker.recognize(canvas);
    await worker.setParameters({ tessedit_pageseg_mode: "3" });
    return scanLinesForHandwriting(canvas, data.lines || []);
  }

  function setProgress(stage) {
    if (!stage) {
      progressText.hidden = true;
      progressText.textContent = "";
      return;
    }
    progressText.hidden = false;
    progressText.textContent = fileProgressLabel ? `${fileProgressLabel} — ${stage}` : stage;
  }

  function getOcrWorker() {
    if (!ocrWorkerPromise) {
      setProgress("OCR 엔진 로딩 중...");
      ocrWorkerPromise = Tesseract.createWorker("kor+eng", 1, {
        workerPath: "js/tesseract/worker.min.js",
        corePath: "js/tesseract/core/tesseract-core-lstm.wasm.js",
        langPath: "js/tesseract/lang",
        logger: (m) => {
          if (m.status === "recognizing text") {
            setProgress(`문자 인식 중... ${Math.round(m.progress * 100)}%`);
          } else if (m.status) {
            setProgress(m.status);
          }
        },
      }).then(async (worker) => {
        // Most scanned Korean forms mix table borders with Korean text;
        // without an explicit page-segmentation mode, layout analysis on
        // a kor+eng model can drop whole regions (e.g. a table's data
        // rows) instead of reading them. PSM 3 (fully automatic) reliably
        // keeps those regions.
        await worker.setParameters({ tessedit_pageseg_mode: "3" });
        return worker;
      });
    }
    return ocrWorkerPromise;
  }

  function showError(message) {
    errorPanel.hidden = false;
    errorText.textContent = message;
  }

  function clearError() {
    errorPanel.hidden = true;
    errorText.textContent = "";
  }

  function resetResults() {
    resultsSection.hidden = true;
    resultsSection.classList.remove("results-section--danger");
    resultsList.innerHTML = "";
    downloadAllBtn.hidden = true;
    successfulResults = [];
    setProgress(null);
  }

  function setSelectedFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const valid = [];
    const invalidNames = [];
    files.forEach((file) => {
      const ext = getExtension(file.name);
      if (ALL_EXTENSIONS.includes(ext)) {
        valid.push(file);
      } else {
        invalidNames.push(file.name);
      }
    });

    clearError();
    resetResults();

    selectedFiles = valid;
    fileNameList.innerHTML = "";
    valid.forEach((file) => {
      const li = document.createElement("li");
      li.textContent = file.name;
      fileNameList.appendChild(li);
    });

    if (invalidNames.length > 0) {
      showError(
        `지원하지 않는 형식이라 제외된 파일: ${invalidNames.join(", ")} ` +
          `(TXT, CSV, TSV, LOG, JSON, MD, XLSX, XLS, PDF, PNG, JPG, BMP, WEBP만 지원합니다.)`
      );
    }

    runBtn.disabled = valid.length === 0;
  }

  function downloadFilenameFor(originalName, forcedExt) {
    const idx = originalName.lastIndexOf(".");
    const base = idx === -1 ? originalName : originalName.slice(0, idx);
    const ext = forcedExt || (idx === -1 ? "" : originalName.slice(idx + 1));
    return `${base}_마스킹.${ext}`;
  }

  function readFileAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file);
    });
  }

  function canvasToBlob(canvas, type) {
    return new Promise((resolve) => canvas.toBlob(resolve, type));
  }

  async function loadFileAsDrawable(file) {
    if (typeof createImageBitmap === "function") {
      try {
        return await createImageBitmap(file);
      } catch (e) {
        // fall through to <img> based loading
      }
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }

  function drawableSize(drawable) {
    return {
      width: drawable.width || drawable.naturalWidth,
      height: drawable.height || drawable.naturalHeight,
    };
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // --- Text files ---

  async function processTextFile(file) {
    const buffer = await readFileAsArrayBuffer(file);
    const encoding = encodingSelect.value;
    const decoder = new TextDecoder(encoding);
    const original = decoder.decode(buffer);
    const { masked, count } = maskText(original);

    return {
      ok: true,
      found: count > 0,
      summary:
        count > 0
          ? `총 ${count}건의 주민등록번호를 찾아 마스킹했습니다.`
          : "주민등록번호 패턴을 찾지 못했습니다. (파일에 변경 사항이 없습니다)",
      blob: new Blob([masked], { type: "text/plain;charset=utf-8" }),
      filename: downloadFilenameFor(file.name),
      preview: { type: "text", text: masked },
    };
  }

  // --- Excel files ---

  async function processExcelFile(file) {
    const buffer = await readFileAsArrayBuffer(file);
    const workbook = XLSX.read(buffer, { type: "array" });
    let totalCount = 0;

    workbook.SheetNames.forEach((sheetName) => {
      const sheet = workbook.Sheets[sheetName];
      Object.keys(sheet).forEach((cellRef) => {
        if (cellRef.startsWith("!")) return;
        const cell = sheet[cellRef];
        if (!cell) return;

        if (cell.t === "s" && typeof cell.v === "string") {
          const { masked, count } = maskText(cell.v);
          if (count > 0) {
            totalCount += count;
            cell.v = masked;
            cell.w = masked;
            cell.h = masked;
          }
          return;
        }

        // Numeric/other cells that render as text matching the pattern
        // (e.g. a 13-digit number formatted with a dash) get converted
        // to a text cell so the mask (with letters like *) can be stored.
        if (typeof cell.w === "string") {
          const { masked, count } = maskText(cell.w);
          if (count > 0) {
            totalCount += count;
            cell.t = "s";
            cell.v = masked;
            cell.w = masked;
            cell.h = masked;
            delete cell.f;
          }
        }
      });
    });

    const outBuffer = XLSX.write(workbook, { bookType: "xlsx", type: "array" });
    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];

    return {
      ok: true,
      found: totalCount > 0,
      summary:
        totalCount > 0
          ? `총 ${totalCount}건의 주민등록번호를 찾아 마스킹했습니다.`
          : "주민등록번호 패턴을 찾지 못했습니다. (파일에 변경 사항이 없습니다)",
      blob: new Blob([outBuffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
      filename: downloadFilenameFor(file.name),
      preview: {
        type: "excel",
        html: firstSheet ? XLSX.utils.sheet_to_html(firstSheet, { editable: false }) : "<p>미리보기를 생성할 수 없습니다.</p>",
      },
    };
  }

  // --- Image files (OCR-based redaction) ---

  async function processImageFile(file) {
    const drawable = await loadFileAsDrawable(file);
    const { width: nativeWidth, height: nativeHeight } = drawableSize(drawable);
    // OCR runs on copies resized to working resolutions; the redaction
    // itself is drawn on a native-size canvas so the downloaded image
    // keeps the original resolution.
    const renderAt = (s) => {
      const c = document.createElement("canvas");
      c.width = Math.round(nativeWidth * s);
      c.height = Math.round(nativeHeight * s);
      c.getContext("2d").drawImage(drawable, 0, 0, c.width, c.height);
      return c;
    };
    const ocr = await ocrRedactionBoxes(renderAt, nativeWidth, nativeHeight, "");
    const boxes = ocr.boxes;

    setProgress("손글씨 숫자 확인 중...");
    const handwrittenBoxes = await findHandwrittenBoxes(ocr.canvas, ocr.lines);
    handwrittenBoxes.forEach((h) => boxes.push(scaleBox(h.box, 1 / ocr.scale)));

    const canvas = document.createElement("canvas");
    canvas.width = nativeWidth;
    canvas.height = nativeHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(drawable, 0, 0, nativeWidth, nativeHeight);
    boxes.forEach((b) => drawRedactionBox(ctx, b));
    setProgress(null);

    const blob = await canvasToBlob(canvas, "image/png");
    return {
      ok: true,
      found: boxes.length > 0,
      summary:
        boxes.length > 0
          ? `총 ${boxes.length}건의 주민등록번호로 추정되는 영역을 마스킹 했습니다.`
          : "주민등록번호로 추정되는 영역을 찾지 못했습니다. (원본과 동일할 수 있습니다)",
      note:
        handwrittenBoxes.length > 0
          ? `*이 중 ${handwrittenBoxes.length}건은 손글씨로 추정되어 자동 인식되었습니다. 인식 정확도가 낮을 수 있으니 미리보기로 꼭 확인하세요.`
          : undefined,
      blob,
      filename: downloadFilenameFor(file.name, "png"),
      preview: { type: "canvas", canvases: [canvas], label: "마스킹 결과 미리보기" },
    };
  }

  // --- PDF files ---

  function buildLinesFromPdfTextContent(textContent, viewport) {
    const scale = viewport.scale || 1;
    const tokens = textContent.items
      .filter((it) => it.str && it.str.trim().length > 0)
      .map((it) => {
        const [x0, yBase] = viewport.convertToViewportPoint(it.transform[4], it.transform[5]);
        const fontHeight = Math.hypot(it.transform[2], it.transform[3]) * scale || 10 * scale;
        const width = Math.abs(it.width) * scale;
        return {
          text: it.str,
          bbox: {
            x0,
            x1: x0 + width,
            y0: yBase - fontHeight,
            y1: yBase + fontHeight * 0.25,
          },
        };
      });

    const lineGroups = new Map();
    tokens.forEach((t) => {
      const key = Math.round(t.bbox.y0 / 4);
      if (!lineGroups.has(key)) lineGroups.set(key, []);
      lineGroups.get(key).push(t);
    });
    return Array.from(lineGroups.values()).map((words) => {
      words.sort((a, b) => a.bbox.x0 - b.bbox.x0);
      return { words };
    });
  }

  // A scanned page can still carry a little real text: a date stamp, a
  // scanner's OCR layer, a header added by a PDF merge tool. Such a page
  // must not be trusted to its text layer alone, or every number that
  // exists only in the scan image is silently skipped. Any image at least
  // this many source pixels is treated as possibly scanned content (a
  // 72dpi A4 scan is ~500k px; logos and QR codes are far smaller).
  const SCAN_IMAGE_MIN_PIXELS = 300_000;

  async function pageHasScanSizedImage(page) {
    const OPS = window.pdfjsLib.OPS;
    const { fnArray, argsArray } = await page.getOperatorList();
    for (let i = 0; i < fnArray.length; i += 1) {
      const fn = fnArray[i];
      const args = argsArray[i] || [];
      let w = 0;
      let h = 0;
      if (fn === OPS.paintImageXObject) {
        [, w, h] = args;
      } else if (fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
        w = args[0] && args[0].width;
        h = args[0] && args[0].height;
      } else {
        continue;
      }
      if ((w || 0) * (h || 0) >= SCAN_IMAGE_MIN_PIXELS) return true;
    }
    return false;
  }

  async function processPdfFile(file) {
    const buffer = await readFileAsArrayBuffer(file);
    const pdfDoc = await window.pdfjsLib.getDocument({ data: buffer }).promise;
    const numPages = pdfDoc.numPages;
    const outPdf = await PDFLib.PDFDocument.create();
    const pageCanvases = [];
    let totalCount = 0;
    let handwrittenCount = 0;

    for (let pageNum = 1; pageNum <= numPages; pageNum += 1) {
      const pagePrefix = numPages > 1 ? `${pageNum}/${numPages} 페이지 ` : "";
      setProgress(`${pagePrefix}렌더링 중...`);

      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const renderScale = computeOcrScale(baseViewport.width, baseViewport.height);
      const viewport = page.getViewport({ scale: renderScale });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext("2d");
      await page.render({ canvasContext: ctx, viewport }).promise;

      const textContent = await page.getTextContent();
      const hasText = textContent.items.some((it) => it.str && it.str.trim().length > 0);

      let boxes = [];
      if (hasText) {
        const lines = buildLinesFromPdfTextContent(textContent, viewport);
        boxes = findRedactionBoxes(lines);
      }
      if (!hasText || (await pageHasScanSizedImage(page))) {
        // The page is already rendered at the primary OCR scale (it's also
        // the output canvas); render separately only for the second pass.
        const renderAt = async (s) => {
          if (s === renderScale) return canvas;
          const vp = page.getViewport({ scale: s });
          const c = document.createElement("canvas");
          c.width = vp.width;
          c.height = vp.height;
          await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
          return c;
        };
        const ocr = await ocrRedactionBoxes(
          renderAt,
          baseViewport.width,
          baseViewport.height,
          `${pagePrefix}(스캔된 페이지) `
        );
        // Text-layer matches (if any) come first; OCR only adds the ones
        // the text layer didn't already cover.
        ocr.boxes
          .map((b) => scaleBox(b, renderScale))
          .forEach((b) => {
            if (!boxes.some((a) => boxesOverlap(a, b))) boxes.push(b);
          });

        setProgress(`${pagePrefix}손글씨 숫자 확인 중...`);
        const handwrittenBoxes = await findHandwrittenBoxes(canvas, ocr.lines);
        handwrittenCount += handwrittenBoxes.length;
        handwrittenBoxes.forEach((h) => boxes.push(h.box));
      }

      totalCount += boxes.length;
      boxes.forEach((b) => drawRedactionBox(ctx, b));

      const pngBlob = await canvasToBlob(canvas, "image/png");
      const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
      const pngImage = await outPdf.embedPng(pngBytes);
      const pageWidthPt = viewport.width / renderScale;
      const pageHeightPt = viewport.height / renderScale;
      const outPage = outPdf.addPage([pageWidthPt, pageHeightPt]);
      outPage.drawImage(pngImage, { x: 0, y: 0, width: pageWidthPt, height: pageHeightPt });

      pageCanvases.push(canvas);
    }
    setProgress(null);

    const outBytes = await outPdf.save();
    const notes = ["*다운로드 되는 PDF는 이미지로 재구성되어 가려진 글자가 남아 있지 않습니다."];
    if (handwrittenCount > 0) {
      notes.push(
        `*이 중 ${handwrittenCount}건은 손글씨로 추정되어 자동 인식되었습니다. 인식 정확도가 낮을 수 있으니 미리보기로 꼭 확인하세요.`
      );
    }
    return {
      ok: true,
      found: totalCount > 0,
      summary:
        totalCount > 0
          ? `총 ${totalCount}건의 주민등록번호로 추정되는 영역을 마스킹 했습니다.`
          : "주민등록번호로 추정되는 영역을 찾지 못했습니다.",
      note: notes.join(" "),
      blob: new Blob([outBytes], { type: "application/pdf" }),
      filename: downloadFilenameFor(file.name),
      preview: { type: "canvas", canvases: pageCanvases, label: "마스킹 결과 미리보기" },
    };
  }

  async function processOneFile(file) {
    const ext = getExtension(file.name);
    const kind = fileKind(ext);
    if (kind === "excel") return processExcelFile(file);
    if (kind === "image") return processImageFile(file);
    if (kind === "pdf") return processPdfFile(file);
    return processTextFile(file);
  }

  // --- Result card rendering ---

  function buildCanvasPreview(container, canvases) {
    const wrap = document.createElement("div");
    wrap.className = "canvas-preview";
    const previewCanvas = document.createElement("canvas");
    wrap.appendChild(previewCanvas);
    container.appendChild(wrap);

    let pageIndex = 0;
    let prevBtn = null;
    let nextBtn = null;
    let indicator = null;

    function render() {
      const c = canvases[pageIndex];
      previewCanvas.width = c.width;
      previewCanvas.height = c.height;
      previewCanvas.getContext("2d").drawImage(c, 0, 0);
      if (indicator) {
        indicator.textContent = `${pageIndex + 1} / ${canvases.length} 페이지`;
        prevBtn.disabled = pageIndex === 0;
        nextBtn.disabled = pageIndex === canvases.length - 1;
      }
    }

    if (canvases.length > 1) {
      const nav = document.createElement("div");
      nav.className = "page-nav";
      prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "page-nav__btn";
      prevBtn.textContent = "◀ 이전";
      indicator = document.createElement("span");
      nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "page-nav__btn";
      nextBtn.textContent = "다음 ▶";
      prevBtn.addEventListener("click", () => {
        if (pageIndex > 0) {
          pageIndex -= 1;
          render();
        }
      });
      nextBtn.addEventListener("click", () => {
        if (pageIndex < canvases.length - 1) {
          pageIndex += 1;
          render();
        }
      });
      nav.appendChild(prevBtn);
      nav.appendChild(indicator);
      nav.appendChild(nextBtn);
      container.appendChild(nav);
    }

    render();
  }

  function isProblemResult(result) {
    return !result.ok || result.found === false;
  }

  function buildResultCard(file, result) {
    const details = document.createElement("details");
    details.className = isProblemResult(result) ? "result-card result-card--danger" : "result-card";
    details.open = true;

    const summary = document.createElement("summary");
    const nameSpan = document.createElement("span");
    nameSpan.className = "result-card__filename";
    nameSpan.textContent = file.name;
    const statusSpan = document.createElement("span");
    statusSpan.className = isProblemResult(result)
      ? "result-card__status result-card__status--error"
      : "result-card__status";
    statusSpan.textContent = result.ok ? result.summary : `오류: ${result.error}`;
    summary.appendChild(nameSpan);
    summary.appendChild(statusSpan);
    if (result.ok && result.note) {
      const noteEl = document.createElement("span");
      noteEl.className = "result-note";
      noteEl.textContent = result.note;
      summary.appendChild(noteEl);
    }
    details.appendChild(summary);

    const body = document.createElement("div");
    body.className = "result-card__body";

    if (!result.ok) {
      const p = document.createElement("p");
      p.textContent = result.error;
      body.appendChild(p);
      details.appendChild(body);
      return details;
    }

    if (result.preview.type === "text") {
      const label = document.createElement("label");
      label.className = "result-label";
      label.textContent = "마스킹 결과 미리보기";
      const textarea = document.createElement("textarea");
      textarea.className = "masked-textarea";
      textarea.readOnly = true;
      textarea.value = result.preview.text;
      body.appendChild(label);
      body.appendChild(textarea);
    } else if (result.preview.type === "excel") {
      const label = document.createElement("label");
      label.className = "result-label";
      label.textContent = "마스킹 결과 미리보기 (첫 번째 시트)";
      const wrap = document.createElement("div");
      wrap.className = "excel-preview";
      wrap.innerHTML = result.preview.html;
      body.appendChild(label);
      body.appendChild(wrap);
    } else if (result.preview.type === "canvas") {
      const label = document.createElement("label");
      label.className = "result-label";
      label.textContent = result.preview.label;
      body.appendChild(label);
      buildCanvasPreview(body, result.preview.canvases);
    }

    const downloadBtn = document.createElement("button");
    downloadBtn.className = "download-btn";
    downloadBtn.innerHTML = `${DOWNLOAD_ICON_SVG} 산출물 다운로드`;
    downloadBtn.addEventListener("click", () => downloadBlob(result.blob, result.filename));
    body.appendChild(downloadBtn);

    details.appendChild(body);
    return details;
  }

  // With a single file, the one result card below already shows this
  // exact summary/note, so the overview header would just repeat it —
  // skip it entirely and only show the header (aggregate count +
  // "전체 산출물 다운로드") once there's more than one file.
  //
  // "완료" only ever means a file was actually masked (found !== false);
  // a file that processed without error but matched nothing is its own
  // "찾지 못함" bucket, kept separate from real processing failures, so
  // e.g. "2개 파일 모두 실패" never gets reported as "2개 마스킹 완료".
  function updateOverallSummary(runResults) {
    const total = selectedFiles.length;

    if (total <= 1) {
      resultsHeader.hidden = true;
      resultSummaryAll.innerHTML = "";
      return;
    }

    resultsHeader.hidden = false;

    const maskedCount = runResults.filter((r) => r.ok && r.found !== false).length;
    const notFoundCount = runResults.filter((r) => r.ok && r.found === false).length;
    const errorCount = runResults.filter((r) => !r.ok).length;

    const parts = [];
    if (maskedCount > 0) parts.push(`${maskedCount}개 마스킹 완료`);
    if (notFoundCount > 0) parts.push(`${notFoundCount}개 주민등록번호를 찾지 못함`);
    if (errorCount > 0) parts.push(`${errorCount}개 처리 실패`);

    resultSummaryAll.innerHTML = "";
    const mainLine = document.createElement("div");
    mainLine.textContent = `총 ${total}개 파일 중 ${parts.join(", ")}`;
    resultSummaryAll.appendChild(mainLine);
  }

  // --- ZIP writer (stored/uncompressed entries — no external dependency) ---

  let crc32Table = null;
  function crc32(bytes) {
    if (!crc32Table) {
      crc32Table = new Uint32Array(256);
      for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
          c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        crc32Table[n] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
      crc = crc32Table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZip(entries) {
    const encoder = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    entries.forEach((entry) => {
      const nameBytes = encoder.encode(entry.name);
      const data = entry.data;
      const crc = crc32(data);
      const size = data.length;

      const localHeader = new DataView(new ArrayBuffer(30));
      localHeader.setUint32(0, 0x04034b50, true);
      localHeader.setUint16(4, 20, true);
      localHeader.setUint16(6, 0x0800, true); // UTF-8 filename flag
      localHeader.setUint16(8, 0, true);
      localHeader.setUint16(10, 0, true);
      localHeader.setUint16(12, 0x21, true);
      localHeader.setUint32(14, crc, true);
      localHeader.setUint32(18, size, true);
      localHeader.setUint32(22, size, true);
      localHeader.setUint16(26, nameBytes.length, true);
      localHeader.setUint16(28, 0, true);
      localParts.push(new Uint8Array(localHeader.buffer), nameBytes, data);

      const centralHeader = new DataView(new ArrayBuffer(46));
      centralHeader.setUint32(0, 0x02014b50, true);
      centralHeader.setUint16(4, 20, true);
      centralHeader.setUint16(6, 20, true);
      centralHeader.setUint16(8, 0x0800, true); // UTF-8 filename flag
      centralHeader.setUint16(10, 0, true);
      centralHeader.setUint16(12, 0, true);
      centralHeader.setUint16(14, 0x21, true);
      centralHeader.setUint32(16, crc, true);
      centralHeader.setUint32(20, size, true);
      centralHeader.setUint32(24, size, true);
      centralHeader.setUint16(28, nameBytes.length, true);
      centralHeader.setUint16(30, 0, true);
      centralHeader.setUint16(32, 0, true);
      centralHeader.setUint16(34, 0, true);
      centralHeader.setUint16(36, 0, true);
      centralHeader.setUint32(38, 0, true);
      centralHeader.setUint32(42, offset, true);
      centralParts.push(new Uint8Array(centralHeader.buffer), nameBytes);

      offset += 30 + nameBytes.length + size;
    });

    const centralOffset = offset;
    const centralSize = centralParts.reduce((s, p) => s + p.length, 0);

    const endRecord = new DataView(new ArrayBuffer(22));
    endRecord.setUint32(0, 0x06054b50, true);
    endRecord.setUint16(4, 0, true);
    endRecord.setUint16(6, 0, true);
    endRecord.setUint16(8, entries.length, true);
    endRecord.setUint16(10, entries.length, true);
    endRecord.setUint32(12, centralSize, true);
    endRecord.setUint32(16, centralOffset, true);
    endRecord.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, new Uint8Array(endRecord.buffer)], { type: "application/zip" });
  }

  function uniqueZipName(name, used) {
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
    const idx = name.lastIndexOf(".");
    const base = idx === -1 ? name : name.slice(0, idx);
    const ext = idx === -1 ? "" : name.slice(idx);
    let n = 2;
    let candidate = `${base}(${n})${ext}`;
    while (used.has(candidate)) {
      n += 1;
      candidate = `${base}(${n})${ext}`;
    }
    used.add(candidate);
    return candidate;
  }

  async function downloadAllResults() {
    if (successfulResults.length === 0) return;
    const used = new Set();
    const entries = [];
    for (const r of successfulResults) {
      const data = new Uint8Array(await r.blob.arrayBuffer());
      entries.push({ name: uniqueZipName(r.filename, used), data });
    }
    downloadBlob(buildZip(entries), "마스킹_결과.zip");
  }

  // --- Main run loop ---

  async function runMasking() {
    if (selectedFiles.length === 0) return;
    clearError();
    runBtn.disabled = true;
    runBtn.textContent = "처리 중...";

    resultsList.innerHTML = "";
    resultsSection.hidden = false;
    downloadAllBtn.hidden = true;
    successfulResults = [];
    const runResults = [];

    const total = selectedFiles.length;
    for (let i = 0; i < total; i += 1) {
      const file = selectedFiles[i];
      fileProgressLabel = total > 1 ? `파일 ${i + 1}/${total} (${file.name})` : file.name;

      let result;
      try {
        result = await processOneFile(file);
      } catch (err) {
        console.error(err);
        result = { ok: false, error: err.message || String(err) };
      }

      if (result.ok) successfulResults.push(result);
      runResults.push(result);
      resultsList.appendChild(buildResultCard(file, result));
    }

    fileProgressLabel = "";
    setProgress(null);
    updateOverallSummary(runResults);
    resultsSection.classList.toggle(
      "results-section--danger",
      runResults.length > 0 && runResults.every(isProblemResult)
    );
    downloadAllBtn.hidden = successfulResults.length < 2;

    runBtn.disabled = false;
    runBtn.textContent = "▶ 실행";
  }

  // --- Event wiring ---

  browseBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => setSelectedFiles(e.target.files));

  ["dragenter", "dragover"].forEach((evt) =>
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropZone.classList.add("dropzone--active");
    })
  );
  ["dragleave", "drop"].forEach((evt) =>
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropZone.classList.remove("dropzone--active");
    })
  );
  dropZone.addEventListener("drop", (e) => {
    setSelectedFiles(e.dataTransfer.files);
  });

  runBtn.addEventListener("click", runMasking);
  downloadAllBtn.addEventListener("click", downloadAllResults);

  // "대표자 개인정보 가리기": opt-in, because the extra pass around each
  // seal stamp costs OCR time and only matters for stamped forms.
  function isStampMaskingOn() {
    return stampToggle.getAttribute("aria-checked") === "true";
  }

  stampToggle.addEventListener("click", () => {
    const on = !isStampMaskingOn();
    stampToggle.setAttribute("aria-checked", String(on));
    stampToggleState.textContent = on ? "ON" : "OFF";
  });

  memoToggleBtn.addEventListener("click", () => {
    const collapsed = memoBoards.classList.toggle("memo-boards--collapsed");
    memoToggleBtn.setAttribute("aria-expanded", String(!collapsed));
  });
})();

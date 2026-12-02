// Reading receipts on the phone: a PDF's own text (pdf.js), or text recognition on a photo or a scanned PDF
// (Tesseract). Both libraries are served from this app and kept for offline use after the first time.
// A photo is first cut down to the receipt itself and, for the server's reader, into strips that keep the print large.

import { linesFromPieces } from "./parse.js";

const V = new URL("../vendor/", import.meta.url).href;
const scripts = {};
function loadScript(src) {
  scripts[src] ||= new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = src; s.onload = res;
    s.onerror = () => { delete scripts[src]; rej(new Error("Could not load " + src)); };
    document.head.append(s);
  });
  return scripts[src];
}

async function pdfjs() {
  await loadScript(V + "pdfjs/pdf.min.js");
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = V + "pdfjs/pdf.worker.min.js";
  return window.pdfjsLib;
}

// { lines } for a PDF with its own text; { pictures } (one canvas a page) for a scanned one.
export async function readPdf(blob) {
  const lib = await pdfjs();
  const pdf = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const pieces = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const tc = await (await pdf.getPage(n)).getTextContent();
    for (const it of tc.items) pieces.push({ page: n, x: it.transform[4], y: it.transform[5], str: it.str });
  }
  const lines = linesFromPieces(pieces);
  if (lines.join("").replace(/\s/g, "").length > 40) return { lines };
  const pictures = [];
  for (let n = 1; n <= Math.min(pdf.numPages, 4); n++) {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(4, 2200 / Math.max(base.width, base.height)) });
    const c = document.createElement("canvas"); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    pictures.push(c);
  }
  return { pictures };
}

export async function readImage(blob) {
  const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
  // Phones refuse very large canvases (a 48-megapixel photo comes out blank), so the picture is held at 12 megapixels at most.
  const k = Math.min(1, 4096 / Math.max(bmp.width, bmp.height), Math.sqrt(12e6 / (bmp.width * bmp.height)));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return { pictures: [c] };
}

// The part of a picture that holds the receipt. A screenshot of an order page has a narrow receipt on a wide page:
// when nearly all the print sits in a band under about half the width, only that band is kept (with a margin), and
// empty space above and below goes too. A photo where the print spans the page is left as it is.
export function receiptPart(source) {
  const W = source.width, H = source.height;
  const k = Math.min(1, 700 / Math.max(W, H));
  const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
  const small = document.createElement("canvas"); small.width = w; small.height = h;
  const sctx = small.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(source, 0, 0, w, h);
  const d = sctx.getImageData(0, 0, w, h).data;
  const lum = new Uint8Array(w * h), hist = new Uint32Array(256);
  for (let i = 0, j = 0; i < d.length; i += 4, j++) { const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; lum[j] = g; hist[g >> 3 << 3]++; }
  let paper = 0;
  for (let g = 0; g < 256; g += 8) if (hist[g] > hist[paper]) paper = g;
  const ink = paper > 110 ? (g) => g < paper - 70 : (g) => g > paper + 70;       // dark print on light paper, or the reverse
  const cols = new Float64Array(w), rows = new Float64Array(h);
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(lum[y * w + x])) { cols[x]++; rows[y]++; total++; }
  let x0 = 0, x1 = w - 1, y0 = 0, y1 = h - 1;
  if (total > 200) {
    let best = w, sum = 0, a = 0;                          // the narrowest run of columns holding 95% of the print
    for (let b = 0; b < w; b++) {
      sum += cols[b];
      while (sum - cols[a] >= total * 0.95) sum -= cols[a++];
      if (sum >= total * 0.95 && b - a + 1 < best) { best = b - a + 1; x0 = a; x1 = b; }
    }
    if (best > w * 0.55) { x0 = 0; x1 = w - 1; }
    else { const pad = Math.round(w * 0.04); x0 = Math.max(0, x0 - pad); x1 = Math.min(w - 1, x1 + pad); }
    const inBand = new Float64Array(h);
    let bandTotal = 0;
    for (let y = 0; y < h; y++) for (let x = x0; x <= x1; x++) if (ink(lum[y * w + x])) { inBand[y]++; bandTotal++; }
    let acc = 0;
    for (let y = 0; y < h; y++) { acc += inBand[y]; if (acc > bandTotal * 0.002) { y0 = Math.max(0, y - Math.round(h * 0.02)); break; } }
    acc = 0;
    for (let y = h - 1; y >= 0; y--) { acc += inBand[y]; if (acc > bandTotal * 0.002) { y1 = Math.min(h - 1, y + Math.round(h * 0.02)); break; } }
  }
  if (x0 === 0 && x1 === w - 1 && y0 === 0 && y1 === h - 1) return source;
  const sx = Math.round(x0 / k), sy = Math.round(y0 / k);
  const out = document.createElement("canvas");
  out.width = Math.min(W - sx, Math.round((x1 - x0 + 1) / k)); out.height = Math.min(H - sy, Math.round((y1 - y0 + 1) / k));
  out.getContext("2d").drawImage(source, sx, sy, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

// For the server's reader: the receipt part of each picture as JPEG strips, top first, at most four in all. A long
// receipt sent as one picture would be shrunk until the prices blur; overlapping strips keep every line whole in one.
export async function strips(pictures) {
  const out = [];
  const EDGE = 1568;
  const parts = pictures.map(receiptPart);
  for (const c of parts) {
    const room = Math.max(1, Math.floor(4 / parts.length));
    const n = Math.max(1, Math.min(room, Math.ceil(c.height / (c.width * 1.05))));
    const step = c.height / n, lap = n > 1 ? Math.round(step * 0.07) : 0;
    for (let i = 0; i < n; i++) {
      const y = Math.max(0, Math.round(i * step) - lap), hh = Math.min(c.height - y, Math.round(step) + 2 * lap);
      const k = Math.min(1, EDGE / Math.max(c.width, hh));
      const s = document.createElement("canvas"); s.width = Math.round(c.width * k); s.height = Math.round(hh * k);
      const ctx = s.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, s.width, s.height);
      ctx.drawImage(c, 0, y, c.width, hh, 0, 0, s.width, s.height);
      const blob = await new Promise((res) => s.toBlob(res, "image/jpeg", 0.88));
      const data = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(blob); });
      out.push({ type: "image/jpeg", data });
    }
  }
  return out.slice(0, 4);
}

let worker = null, idle = null;
async function tesseract(onProgress) {
  await loadScript(V + "tesseract/tesseract.min.js");
  if (!worker) {
    worker = await window.Tesseract.createWorker("eng", 1, {
      workerPath: V + "tesseract/worker.min.js",
      corePath: V + "tesseract/core",
      langPath: V + "tesseract/lang",
      gzip: false,
      workerBlobURL: false,           // a worker from this site's own file stays inside the offline cache
      logger: (m) => { if (m.status === "recognizing text") onProgress?.(m.progress); },
    });
    // One uniform block: keeps each product and its price on the same line instead of splitting price columns off.
    await worker.setParameters({ tessedit_pageseg_mode: "6", preserve_interword_spaces: "1" });
  }
  clearTimeout(idle);
  idle = setTimeout(() => { worker?.terminate(); worker = null; }, 120000);
  return worker;
}

// Greyscale and stretch the contrast: faded till receipts read much better.
function prepare(source) {
  const w0 = source.width, h0 = source.height;
  let scale = Math.min(w0, h0) < 1400 ? Math.min(2, 1400 / Math.min(w0, h0)) : 1;
  const longest = Math.min(w0, h0) * 3 < Math.max(w0, h0) ? 5200 : 2600;      // a long narrow receipt keeps its width
  if (Math.max(w0, h0) * scale > longest) scale = longest / Math.max(w0, h0);
  const c = document.createElement("canvas");
  c.width = Math.round(w0 * scale); c.height = Math.round(h0 * scale);
  const ctx = c.getContext("2d");
  ctx.drawImage(source, 0, 0, c.width, c.height);
  const img = ctx.getImageData(0, 0, c.width, c.height), d = img.data;
  let lo = 255, hi = 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = g; hist[g]++; }
  const n = d.length / 4; let acc = 0;
  for (let g = 0; g < 256; g++) { acc += hist[g]; if (acc > n * 0.02) { lo = g; break; } }
  acc = 0;
  for (let g = 255; g >= 0; g--) { acc += hist[g]; if (acc > n * 0.02) { hi = g; break; } }
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, ((d[i] - lo) * 255) / span)); d[i] = d[i + 1] = d[i + 2] = v; }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Text recognition on the phone: the lines of one picture, top to bottom.
export async function recognise(picture, onStep) {
  onStep?.("Preparing the reader…");
  const w = await tesseract((p) => onStep?.(`Reading the receipt… ${Math.round(p * 100)}%`));
  const { data } = await w.recognize(prepare(receiptPart(picture)), { rotateAuto: true }, { text: true, blocks: true });
  const words = (data.words || []).filter((x) => x.text.trim() && x.confidence > 20);
  if (!words.length) return data.text.split("\n").map((l) => l.trim()).filter(Boolean);
  // Rebuild lines from where each word sits, so a price far to the right stays with its product.
  const hs = words.map((x) => x.bbox.y1 - x.bbox.y0).sort((a, b) => a - b);
  const tol = Math.max(4, hs[hs.length >> 1] * 0.6);
  return linesFromPieces(words.map((x) => ({ page: 1, x: x.bbox.x0, y: -(x.bbox.y0 + x.bbox.y1) / 2, str: x.text })), tol, " ");
}

// A smaller copy of a photo for keeping: 5 megapixels at most, so a long screenshot can still be read again later.
export async function shrinkPhoto(file) {
  if (!file.type.startsWith("image/") || file.type === "image/gif") return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, 3200 / Math.max(bmp.width, bmp.height), Math.sqrt(5e6 / (bmp.width * bmp.height)));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.8));
    return blob && blob.size < file.size ? blob : file;
  } catch { return file; }
}

// Fetch the reading tools now, so receipts can be read later with no signal.
export async function warmUp() {
  const simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  const files = ["pdfjs/pdf.min.js", "pdfjs/pdf.worker.min.js", "tesseract/tesseract.min.js", "tesseract/worker.min.js",
    `tesseract/core/tesseract-core-${simd ? "simd-" : ""}lstm.wasm.js`, "tesseract/lang/eng.traineddata"];
  for (const f of files) { const r = await fetch(V + f); if (!r.ok) throw new Error(f); await r.arrayBuffer(); }
}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

export interface BigoCardCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr?: number;
}

export interface BigoCardRenderInfo {
  bigoId: string;
  nickname?: string | null;
  beansAmount: number;
  usdAmount: number;
  orderTime?: string | null;
  portalStatus?: string | null;
  avatarBase64?: string | null;
  avatarUrl?: string | null;
}

function escapeXml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodeBase64Image(raw: string | null | undefined): Buffer | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();
  if (!cleaned) return null;
  try {
    const buf = Buffer.from(cleaned, "base64");
    return buf.length >= 100 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Crops an exact <li> card out of a real chrome.tabs.captureVisibleTab PNG screenshot.
 * Returns null if the screenshot is invalid or appears to be a blank/minimized frame
 * (so caller seamlessly falls back to renderBigoUnconfirmedCardPng!).
 */
export async function cropBigoCardFromScreenshot(params: {
  screenshotBase64?: string | null;
  cropRect?: BigoCardCropRect | null;
}): Promise<Buffer | null> {
  const buf = decodeBase64Image(params.screenshotBase64);
  const rect = params.cropRect;
  if (!buf || !rect) return null;
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 80 ||
    rect.height < 40
  ) {
    return null;
  }

  try {
    const meta = await sharp(buf).metadata();
    const imgW = meta.width ?? 0;
    const imgH = meta.height ?? 0;
    if (imgW < 100 || imgH < 100) return null;

    const dpr =
      typeof rect.dpr === "number" && Number.isFinite(rect.dpr) && rect.dpr >= 0.5 && rect.dpr <= 4
        ? rect.dpr
        : 1;
    const pad = Math.round(8 * dpr);

    const left = Math.max(0, Math.min(imgW - 2, Math.floor(rect.x * dpr) - pad));
    const top = Math.max(0, Math.min(imgH - 2, Math.floor(rect.y * dpr) - pad));
    const right = Math.min(imgW, Math.ceil((rect.x + rect.width) * dpr) + pad);
    const bottom = Math.min(imgH, Math.ceil((rect.y + rect.height) * dpr) + pad);

    const width = right - left;
    const height = bottom - top;
    if (width < 80 || height < 40) return null;

    const cropped = await sharp(buf)
      .extract({ left, top, width, height })
      .png({ compressionLevel: 7 })
      .toBuffer();

    // Guard against black/white blank frames when Chrome is minimized or Windows RDP session is locked!
    const stats = await sharp(cropped).stats();
    const rgbStdevs = stats.channels.slice(0, 3).map((c) => c.stdev);
    const maxStdev = Math.max(...rgbStdevs, 0);
    if (maxStdev < 3.5) {
      return null;
    }

    return cropped;
  } catch {
    return null;
  }
}

async function fetchSafeAvatarBuffer(avatarUrl: string): Promise<Buffer | null> {
  try {
    const u = new URL(avatarUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    // Only fetch from public non-loopback hosts
    const host = u.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.")
    ) {
      return null;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch(u.toString(), {
        signal: ctrl.signal,
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      return buf.length >= 100 && buf.length <= 2 * 1024 * 1024 ? buf : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * Fallback crisp HiDPI card renderer matching the exact Bigo #/withdrawOrderList card aesthetic
 * when direct tab screenshot capture isn't available (e.g. minimized Chrome or locked RDP session).
 */
export async function renderBigoUnconfirmedCardPng(card: BigoCardRenderInfo): Promise<Buffer> {
  const W = 880;
  const H = 290;
  const nicknameDisplay = (card.nickname || card.bigoId || "Idol").trim().slice(0, 32);
  const bigoIdDisplay = `Bigo ID ${card.bigoId.trim()}`;
  const beansDisplay = String(Math.max(0, Math.round(card.beansAmount || 0)));
  const usdDisplay = `$ ${Number(card.usdAmount || 0).toFixed(2)}`;
  const timeDisplay = (card.orderTime || "").trim() || "—";
  const statusDisplay = (card.portalStatus || "Hóa đơn chưa được xác nhận").trim();
  const initial = (nicknameDisplay.replace(/[^\p{L}\p{N}]/gu, "").charAt(0) || "B").toUpperCase();

  let avatarCircularPng: Buffer | null = null;
  const rawAvatar =
    decodeBase64Image(card.avatarBase64) ??
    (card.avatarUrl ? await fetchSafeAvatarBuffer(card.avatarUrl) : null);

  if (rawAvatar) {
    try {
      const maskSvg = Buffer.from(
        `<svg width="112" height="112" xmlns="http://www.w3.org/2000/svg"><circle cx="56" cy="56" r="56" fill="#fff"/></svg>`
      );
      avatarCircularPng = await sharp(rawAvatar)
        .resize(112, 112, { fit: "cover" })
        .composite([{ input: maskSvg, blend: "dest-in" }])
        .png()
        .toBuffer();
    } catch {
      avatarCircularPng = null;
    }
  }

  const avatarFallbackSvg = avatarCircularPng
    ? ""
    : `
      <circle cx="96" cy="100" r="56" fill="#e2e8f0" />
      <text x="96" y="114" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="40" font-weight="700" fill="#475569">${escapeXml(initial)}</text>
    `;

  const svg = `
  <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
    <rect x="0" y="0" width="${W}" height="${H}" fill="#f8fafc" />
    <rect x="14" y="14" width="${W - 28}" height="${H - 28}" rx="18" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.5" />

    ${avatarFallbackSvg}

    <!-- Nickname & Bigo ID -->
    <text x="178" y="88" font-family="Segoe UI, Arial, sans-serif" font-size="30" font-weight="700" fill="#0f172a">${escapeXml(nicknameDisplay)}</text>
    <text x="178" y="132" font-family="Segoe UI, Arial, sans-serif" font-size="24" font-weight="400" fill="#64748b">${escapeXml(bigoIdDisplay)}</text>

    <!-- Bean icon + beans count + USD amount -->
    <circle cx="${W - 196}" cy="78" r="15" fill="#fbbf24" stroke="#f59e0b" stroke-width="2" />
    <ellipse cx="${W - 196}" cy="78" rx="7" ry="10" fill="#fef3c7" opacity="0.7" />
    <text x="${W - 46}" y="89" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="32" font-weight="800" fill="#0f172a">${escapeXml(beansDisplay)}</text>
    <text x="${W - 46}" y="132" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="25" font-weight="500" fill="#64748b">${escapeXml(usdDisplay)}</text>

    <!-- Divider -->
    <line x1="40" y1="176" x2="${W - 40}" y2="176" stroke="#e2e8f0" stroke-width="1.5" />

    <!-- Bottom row: orderTime & red Unconfirmed status -->
    <text x="40" y="226" font-family="Segoe UI, Arial, sans-serif" font-size="23" font-weight="400" fill="#64748b">${escapeXml(timeDisplay)}</text>
    <text x="${W - 44}" y="226" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="26" font-weight="600" fill="#ef4444">${escapeXml(statusDisplay)}</text>
    <text x="${W - 44}" y="260" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="24" font-weight="600" fill="#64748b">&#8250;</text>
  </svg>`;

  let pipeline = sharp(Buffer.from(svg));
  if (avatarCircularPng) {
    pipeline = pipeline.composite([{ input: avatarCircularPng, left: 40, top: 44 }]);
  }
  return pipeline.png({ compressionLevel: 7 }).toBuffer();
}

/**
 * Saves 1 card PNG or stitches multiple card PNGs vertically into a single clean PNG file
 * under `uploads/bigo-reminders/` for clean single-image Zalo delivery!
 */
export async function composeAndSaveBigoReminderPng(
  cardBuffers: Buffer[],
  uploadsDir: string
): Promise<{ filePath: string; relativeUrl: string }> {
  if (cardBuffers.length === 0) {
    throw new Error("Không có ảnh thẻ đơn để ghép.");
  }

  const outDir = path.join(uploadsDir, "bigo-reminders");
  fs.mkdirSync(outDir, { recursive: true });
  const filename = `remind-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`;
  const filePath = path.join(outDir, filename);
  const relativeUrl = `/uploads/bigo-reminders/${filename}`;

  if (cardBuffers.length === 1) {
    const meta = await sharp(cardBuffers[0]).metadata();
    const w = meta.width ?? 880;
    const outBuf =
      w > 960
        ? await sharp(cardBuffers[0]).resize({ width: 960 }).png({ compressionLevel: 7 }).toBuffer()
        : cardBuffers[0];
    fs.writeFileSync(filePath, outBuf);
    return { filePath, relativeUrl };
  }

  // Normalize all cards to the same clean width (clamped 560..920) and stack vertically with 12px gaps
  const metas = await Promise.all(cardBuffers.map((b) => sharp(b).metadata()));
  const rawMaxW = Math.max(...metas.map((m) => m.width ?? 880), 560);
  const targetW = Math.min(920, Math.max(560, rawMaxW));
  const pad = 16;
  const gap = 12;

  const resizedCards: Array<{ buf: Buffer; height: number }> = [];
  for (const buf of cardBuffers) {
    const resized = await sharp(buf)
      .resize({ width: targetW, withoutEnlargement: false })
      .png({ compressionLevel: 7 })
      .toBuffer();
    const m = await sharp(resized).metadata();
    resizedCards.push({ buf: resized, height: m.height ?? 260 });
  }

  const totalH =
    pad * 2 +
    resizedCards.reduce((sum, c) => sum + c.height, 0) +
    gap * (resizedCards.length - 1);

  const composites: sharp.OverlayOptions[] = [];
  let y = pad;
  for (const c of resizedCards) {
    composites.push({ input: c.buf, left: pad, top: y });
    y += c.height + gap;
  }

  const stacked = await sharp({
    create: {
      width: targetW + pad * 2,
      height: totalH,
      channels: 4,
      background: { r: 241, g: 245, b: 249, alpha: 1 },
    },
  })
    .composite(composites)
    .png({ compressionLevel: 7 })
    .toBuffer();

  fs.writeFileSync(filePath, stacked);
  return { filePath, relativeUrl };
}

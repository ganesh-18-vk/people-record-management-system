import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { getDatabase } from "@netlify/database";

export const config = {
  path: "/api/*",
};

const MIN_PASSWORD_LENGTH = 6;
const MAX_PEOPLE_PER_RECORD = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_DOC_EXTS = new Set(["pdf", "png", "jpg", "jpeg"]);
const ALLOWED_PAYMENT_EXTS = new Set(["pdf", "png", "jpg", "jpeg"]);
const SESSION_COOKIE = "prms_session";
const BLOB_STORE_NAME = "prms-uploads";

const ROOMS_BY_FLOOR = [
  { floor: "First Floor", rooms: Array.from({ length: 10 }, (_, i) => String(101 + i)) },
  { floor: "Second Floor", rooms: Array.from({ length: 10 }, (_, i) => String(201 + i)) },
];
const VALID_ROOMS = new Set(ROOMS_BY_FLOOR.flatMap((g) => g.rooms));

const MIME_BY_EXT = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

let schemaReadyPromise = null;
let secretsCache = null;

function getDb() {
  return getDatabase();
}

async function ensureSchema(db) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await db.sql`
        CREATE TABLE IF NOT EXISTS app_config (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `;
      await db.sql`
        CREATE TABLE IF NOT EXISTS users (
          id SERIAL PRIMARY KEY,
          username VARCHAR(80) UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          is_admin BOOLEAN NOT NULL DEFAULT FALSE,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await db.sql`
        CREATE TABLE IF NOT EXISTS people (
          id SERIAL PRIMARY KEY,
          name VARCHAR(160) NOT NULL,
          phone VARCHAR(25) NOT NULL,
          address TEXT,
          notes TEXT,
          room_number VARCHAR(10),
          num_people INTEGER NOT NULL DEFAULT 1,
          check_in TIMESTAMP NULL,
          check_out TIMESTAMP NULL,
          payment_method VARCHAR(20) NOT NULL DEFAULT 'cash',
          created_by_id INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await db.sql`
        CREATE TABLE IF NOT EXISTS person_members (
          id SERIAL PRIMARY KEY,
          person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          slot INTEGER NOT NULL,
          aadhaar_encrypted TEXT,
          aadhaar_last4 VARCHAR(4),
          UNIQUE (person_id, slot)
        )
      `;
      await db.sql`
        CREATE TABLE IF NOT EXISTS documents (
          id SERIAL PRIMARY KEY,
          person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          original_name VARCHAR(255) NOT NULL,
          blob_key TEXT UNIQUE NOT NULL,
          content_type VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
          category VARCHAR(32) NOT NULL DEFAULT 'document',
          member_slot INTEGER NULL,
          uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await db.sql`CREATE INDEX IF NOT EXISTS ix_people_name ON people (name)`;
      await db.sql`CREATE INDEX IF NOT EXISTS ix_people_phone ON people (phone)`;
      await db.sql`CREATE INDEX IF NOT EXISTS ix_people_room_number ON people (room_number)`;
      await db.sql`CREATE INDEX IF NOT EXISTS ix_person_members_last4 ON person_members (aadhaar_last4)`;
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  await schemaReadyPromise;
}

function getEnv(name) {
  try {
    if (typeof Netlify !== "undefined" && Netlify?.env?.get) {
      return Netlify.env.get(name) || "";
    }
  } catch {
    // Fallback to process.env
  }
  return process.env[name] || "";
}

async function getOrCreateConfigSecret(db, key, bytes) {
  await db.sql`
    INSERT INTO app_config (key, value)
    VALUES (${key}, ${crypto.randomBytes(bytes).toString("base64")})
    ON CONFLICT (key) DO NOTHING
  `;
  const rows = await db.sql`SELECT value FROM app_config WHERE key = ${key}`;
  return rows[0].value;
}

async function getSecrets(db) {
  if (secretsCache) return secretsCache;
  const envSession = getEnv("APP_SECRET").trim();
  const envEnc = getEnv("ENCRYPTION_KEY").trim();
  const sessionSecret = envSession || (await getOrCreateConfigSecret(db, "session_secret", 48));
  const encRaw = envEnc || (await getOrCreateConfigSecret(db, "encryption_key", 32));
  const encryptionKey = crypto.createHash("sha256").update(encRaw).digest();
  secretsCache = { sessionSecret, encryptionKey };
  return secretsCache;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hexHash] = parts;
  const expected = Buffer.from(hexHash, "hex");
  const actual = crypto.scryptSync(password, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function encryptAadhaar(raw, encryptionKey) {
  const cleaned = String(raw || "").replace(/[\s-]/g, "");
  if (!cleaned) return { encrypted: null, last4: null };
  if (!/^\d{12}$/.test(cleaned)) {
    throw new HttpError(400, "Aadhaar number must contain exactly 12 digits.");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, iv);
  const ct = Buffer.concat([cipher.update(cleaned, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const encrypted = `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
  return { encrypted, last4: cleaned.slice(-4) };
}

function decryptAadhaar(encrypted, encryptionKey) {
  if (!encrypted) return "";
  try {
    const parts = String(encrypted).split(":");
    if (parts.length !== 4 || parts[0] !== "v1") return "Unavailable";
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const ct = Buffer.from(parts[3], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return "Unavailable (encryption key mismatch)";
  }
}

function signSessionToken(userId, sessionSecret) {
  const payload = Buffer.from(
    JSON.stringify({ uid: Number(userId), exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", sessionSecret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token, sessionSecret) {
  if (!token || typeof token !== "string") return null;
  const idx = token.indexOf(".");
  if (idx <= 0) return null;
  const payload = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = crypto.createHmac("sha256", sessionSecret).update(payload).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data?.uid || !data?.exp || Date.now() > data.exp) return null;
    return Number(data.uid);
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function isHttps(req) {
  const proto = req.headers.get("x-forwarded-proto") || "";
  return proto === "https" || new URL(req.url).protocol === "https:";
}

function makeSessionCookie(token, req, clear = false) {
  const parts = [
    `${SESSION_COOKIE}=${clear ? "" : encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    clear ? "Max-Age=0" : `Max-Age=${7 * 24 * 60 * 60}`,
  ];
  if (isHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

function sameOriginCheck(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const origin = req.headers.get("origin");
  if (!origin) return;
  const reqOrigin = new URL(req.url).origin;
  if (origin !== reqOrigin) {
    throw new HttpError(403, "Cross-origin request blocked.");
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function getExt(filename) {
  const idx = String(filename || "").lastIndexOf(".");
  if (idx < 0) return "";
  return filename.slice(idx + 1).toLowerCase();
}

function sanitizeFilename(filename, fallbackStem, ext) {
  const base = String(filename || "")
    .replace(/.*[\\/]/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base || !base.includes(".") || getExt(base) !== ext) {
    return `${fallbackStem}.${ext}`;
  }
  return base.slice(0, 180);
}

export function parseDateTimeInput(raw, label) {
  const value = String(raw || "").trim().replace(/\s+/g, " ");
  if (!value) return null;

  // ISO: YYYY-MM-DD[T ]HH:MM[:SS]
  let m = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, y, mo, d, h = "0", mn = "0"] = m;
    return validateDateParts(+y, +mo, +d, +h, +mn, label);
  }

  // DD-MM-YYYY or DD/MM/YYYY with optional 24h or 12h AM/PM
  m = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i);
  if (m) {
    const d = +m[1];
    const mo = +m[2];
    const y = +m[3];
    let h = m[4] ? +m[4] : 0;
    const mn = m[5] ? +m[5] : 0;
    if (m[6]) {
      if (h < 1 || h > 12) throw new HttpError(400, `Invalid ${label} hour.`);
      const ap = m[6].toUpperCase();
      if (ap === "PM" && h < 12) h += 12;
      if (ap === "AM" && h === 12) h = 0;
    }
    return validateDateParts(y, mo, d, h, mn, label);
  }

  // YYYY-MM-DD hh:mm AM/PM
  m = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (m) {
    let h = +m[4];
    const ap = m[6].toUpperCase();
    if (ap === "PM" && h < 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    return validateDateParts(+m[1], +m[2], +m[3], h, +m[5], label);
  }

  throw new HttpError(
    400,
    `Invalid ${label} date and time. Use the calendar button or type DD-MM-YYYY hh:mm AM/PM (e.g. 20-12-2026 02:30 PM).`
  );
}

function validateDateParts(y, mo, d, h, mn, label) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mn < 0 || mn > 59) {
    throw new HttpError(400, `Invalid ${label} date and time.`);
  }
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mn));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new HttpError(400, `Invalid ${label} calendar date.`);
  }
  const p = (n) => String(n).padStart(2, "0");
  return `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mn)}`;
}

function formatReadable(isoMin) {
  if (!isoMin) return "";
  const m = String(isoMin).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return String(isoMin);
  const [, y, mo, d, hStr, mn] = m;
  const h = Number(hStr);
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${d} ${MONTHS_SHORT[Number(mo) - 1]} ${y}, ${String(h12).padStart(2, "0")}:${mn} ${ampm}`;
}

function formatBookingWindow(ci, co) {
  if (ci && co) return `${formatReadable(ci)} to ${formatReadable(co)}`;
  if (ci) return `from ${formatReadable(ci)} (no check-out set yet)`;
  if (co) return `until ${formatReadable(co)} (no check-in set)`;
  return "dates not specified (active assignment)";
}

export function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  const aBeforeBEnd = !aStart || !bEnd || aStart < bEnd;
  const bBeforeAEnd = !bStart || !aEnd || bStart < aEnd;
  return aBeforeBEnd && bBeforeAEnd;
}

function csvCell(val) {
  if (val === null || val === undefined) return '""';
  let s = String(val);
  if (s && ["=", "+", "-", "@", "\t", "\r"].includes(s[0])) {
    s = "'" + s;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

async function hasUsers(db) {
  const rows = await db.sql`SELECT id FROM users LIMIT 1`;
  return rows.length > 0;
}

async function getCurrentUser(db, req, secrets) {
  const cookies = parseCookies(req);
  const uid = verifySessionToken(cookies[SESSION_COOKIE], secrets.sessionSecret);
  if (!uid) return null;
  const rows = await db.sql`
    SELECT id, username, is_admin, active FROM users WHERE id = ${uid} LIMIT 1
  `;
  if (!rows.length || !rows[0].active) return null;
  return rows[0];
}

function requireUser(user) {
  if (!user) throw new HttpError(401, "Please sign in to continue.");
}

function requireAdmin(user) {
  requireUser(user);
  if (!user.is_admin) throw new HttpError(403, "Administrator access required.");
}

function getUploadStore() {
  return getStore({ name: BLOB_STORE_NAME, consistency: "strong" });
}

async function findRoomConflict(db, roomNumber, checkIn, checkOut, excludeId = null) {
  if (!roomNumber) return null;
  const rows =
    excludeId !== null
      ? await db.sql`
          SELECT id, name,
            TO_CHAR(check_in, 'YYYY-MM-DD"T"HH24:MI') AS check_in,
            TO_CHAR(check_out, 'YYYY-MM-DD"T"HH24:MI') AS check_out
          FROM people
          WHERE room_number = ${roomNumber} AND id <> ${excludeId}
        `
      : await db.sql`
          SELECT id, name,
            TO_CHAR(check_in, 'YYYY-MM-DD"T"HH24:MI') AS check_in,
            TO_CHAR(check_out, 'YYYY-MM-DD"T"HH24:MI') AS check_out
          FROM people
          WHERE room_number = ${roomNumber}
        `;
  for (const other of rows) {
    if (intervalsOverlap(checkIn, checkOut, other.check_in, other.check_out)) {
      return other;
    }
  }
  return null;
}

async function saveUploadedFile(db, store, personId, file, category, memberSlot, allowedExts, defaultStem, errMsg) {
  if (!(file instanceof File) || !file.name || file.size === 0) return null;
  if (file.size > MAX_FILE_BYTES) {
    throw new HttpError(400, `"${file.name}" exceeds the 10 MB per-file limit.`);
  }
  const ext = getExt(file.name);
  if (!allowedExts.has(ext)) {
    throw new HttpError(400, errMsg);
  }
  const safeName = sanitizeFilename(file.name, defaultStem, ext);
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
  const blobKey = `${personId}/${crypto.randomUUID()}_${safeName}`;
  await store.set(blobKey, file, { metadata: { originalName: safeName, contentType } });
  await db.sql`
    INSERT INTO documents (person_id, original_name, blob_key, content_type, category, member_slot)
    VALUES (${personId}, ${safeName}, ${blobKey}, ${contentType}, ${category}, ${memberSlot})
  `;
  return blobKey;
}

async function deleteBlobsQuietly(store, keys) {
  for (const key of keys) {
    try {
      await store.delete(key);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function parsePaymentMethod(form) {
  const vals = form.getAll("payment_method").map((v) => String(v));
  if (vals.includes("cash") && vals.includes("online")) {
    throw new HttpError(400, "Please select only one payment option: Cash or Online Payment.");
  }
  return vals.includes("online") ? "online" : "cash";
}

function parseNumPeople(raw) {
  const n = Number(String(raw || "1").trim());
  if (!Number.isInteger(n) || n < 1 || n > MAX_PEOPLE_PER_RECORD) {
    throw new HttpError(400, `Number of people must be between 1 and ${MAX_PEOPLE_PER_RECORD}.`);
  }
  return n;
}

function dbTimestampParam(isoMin) {
  return isoMin ? `${isoMin.replace("T", " ")}:00` : null;
}

async function handleSavePerson(db, req, secrets, user, existingId = null) {
  let existing = null;
  if (existingId !== null) {
    const rows = await db.sql`SELECT id, payment_method FROM people WHERE id = ${existingId} LIMIT 1`;
    if (!rows.length) throw new HttpError(404, "Record not found.");
    existing = rows[0];
  }

  const form = await req.formData();
  const name = String(form.get("name") || "").trim();
  const phone = String(form.get("phone") || "").trim();
  const address = String(form.get("address") || "").trim();
  const notes = String(form.get("notes") || "").trim();
  if (!name || !phone) throw new HttpError(400, "Name and phone number are required.");
  if (name.length > 160) throw new HttpError(400, "Name must be 160 characters or fewer.");
  if (phone.length > 25) throw new HttpError(400, "Phone number must be 25 characters or fewer.");

  const numPeople = parseNumPeople(form.get("num_people"));
  const checkIn = parseDateTimeInput(form.get("check_in"), "check-in");
  const checkOut = parseDateTimeInput(form.get("check_out"), "check-out");
  if (checkIn && checkOut && checkOut <= checkIn) {
    throw new HttpError(400, "Check-out date and time must be after check-in.");
  }

  const roomRaw = String(form.get("room_number") || "").trim();
  const roomNumber = roomRaw || null;
  if (roomNumber && !VALID_ROOMS.has(roomNumber)) {
    throw new HttpError(400, "Please select a valid room number (101–110 or 201–210).");
  }

  if (roomNumber) {
    const conflict = await findRoomConflict(db, roomNumber, checkIn, checkOut, existingId);
    if (conflict) {
      throw new HttpError(
        400,
        `Room ${roomNumber} is already assigned to ${conflict.name} (${formatBookingWindow(
          conflict.check_in,
          conflict.check_out
        )}). Please choose a different room or adjust the check-in/check-out dates.`
      );
    }
  }

  const paymentMethod = parsePaymentMethod(form);
  const paymentFiles = form
    .getAll("payment_screenshot")
    .filter((f) => f instanceof File && f.name && f.size > 0);
  if (paymentFiles.length > 0 && paymentMethod !== "online") {
    throw new HttpError(400, "Select 'Online Payment' before uploading payment proof.");
  }
  for (const f of paymentFiles) {
    if (f.size > MAX_FILE_BYTES) {
      throw new HttpError(400, `"${f.name}" exceeds the 10 MB per-file limit.`);
    }
    if (!ALLOWED_PAYMENT_EXTS.has(getExt(f.name))) {
      throw new HttpError(400, "Payment proof files must be PDF, JPG, JPEG or PNG.");
    }
  }

  // Validate per-person Aadhaar & supporting doc extensions BEFORE writing DB/Blobs
  const aadhaarUpdates = [];
  const docUploads = [];
  for (let slot = 1; slot <= numPeople; slot++) {
    const rawAadhaar = String(form.get(`aadhaar_${slot}`) || "").trim();
    if (rawAadhaar) {
      try {
        const enc = encryptAadhaar(rawAadhaar, secrets.encryptionKey);
        aadhaarUpdates.push({ slot, ...enc });
      } catch (err) {
        throw new HttpError(400, `Person ${slot}: ${err.message}`);
      }
    }
    const files = form
      .getAll(`documents_${slot}`)
      .filter((f) => f instanceof File && f.name && f.size > 0);
    for (const f of files) {
      if (f.size > MAX_FILE_BYTES) {
        throw new HttpError(400, `Person ${slot}: "${f.name}" exceeds the 10 MB per-file limit.`);
      }
      if (!ALLOWED_DOC_EXTS.has(getExt(f.name))) {
        throw new HttpError(
          400,
          `Person ${slot}: Only PDF, PNG, JPG and JPEG files are allowed for supporting documents.`
        );
      }
      docUploads.push({ slot, file: f });
    }
  }

  let personId = existingId;
  const ciParam = dbTimestampParam(checkIn);
  const coParam = dbTimestampParam(checkOut);

  let hadScreenshots = false;
  if (existingId === null) {
    const inserted = await db.sql`
      INSERT INTO people (name, phone, address, notes, room_number, num_people, check_in, check_out, payment_method, created_by_id)
      VALUES (${name}, ${phone}, ${address || null}, ${notes || null}, ${roomNumber}, ${numPeople}, ${ciParam}::timestamp, ${coParam}::timestamp, ${paymentMethod}, ${user.id})
      RETURNING id
    `;
    personId = inserted[0].id;
  } else {
    const prevShots = await db.sql`
      SELECT id FROM documents WHERE person_id = ${existingId} AND category = 'payment_screenshot' LIMIT 1
    `;
    hadScreenshots = prevShots.length > 0;
    await db.sql`
      UPDATE people
      SET name = ${name},
          phone = ${phone},
          address = ${address || null},
          notes = ${notes || null},
          room_number = ${roomNumber},
          num_people = ${numPeople},
          check_in = ${ciParam}::timestamp,
          check_out = ${coParam}::timestamp,
          payment_method = ${paymentMethod}
      WHERE id = ${existingId}
    `;
  }

  for (const upd of aadhaarUpdates) {
    await db.sql`
      INSERT INTO person_members (person_id, slot, aadhaar_encrypted, aadhaar_last4)
      VALUES (${personId}, ${upd.slot}, ${upd.encrypted}, ${upd.last4})
      ON CONFLICT (person_id, slot)
      DO UPDATE SET aadhaar_encrypted = EXCLUDED.aadhaar_encrypted, aadhaar_last4 = EXCLUDED.aadhaar_last4
    `;
  }

  const uploadedKeys = [];
  if (docUploads.length > 0 || (paymentMethod === "online" && paymentFiles.length > 0)) {
    const store = getUploadStore();
    try {
      for (const item of docUploads) {
        const key = await saveUploadedFile(
          db,
          store,
          personId,
          item.file,
          "document",
          item.slot,
          ALLOWED_DOC_EXTS,
          "document",
          `Person ${item.slot}: Only PDF, PNG, JPG and JPEG files are allowed for supporting documents.`
        );
        if (key) uploadedKeys.push(key);
      }
      if (paymentMethod === "online") {
        for (const f of paymentFiles) {
          const key = await saveUploadedFile(
            db,
            store,
            personId,
            f,
            "payment_screenshot",
            null,
            ALLOWED_PAYMENT_EXTS,
            "payment_proof",
            "Payment proof files must be PDF, JPG, JPEG or PNG."
          );
          if (key) uploadedKeys.push(key);
        }
      }
    } catch (err) {
      await deleteBlobsQuietly(store, uploadedKeys);
      if (existingId === null) {
        await db.sql`DELETE FROM people WHERE id = ${personId}`;
      }
      throw err;
    }
  }

  const message =
    existingId === null
      ? "Record saved successfully."
      : paymentMethod !== "online" && hadScreenshots
      ? "Record updated. Previously uploaded payment proof was kept safely."
      : "Record updated.";

  return jsonResponse({ id: personId, message }, existingId === null ? 201 : 200);
}

export default async (req) => {
  try {
    sameOriginCheck(req);
    const db = getDb();
    await ensureSchema(db);
    const secrets = await getSecrets(db);
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method.toUpperCase();

    // GET /api/me
    if (method === "GET" && path === "/api/me") {
      const needsSetup = !(await hasUsers(db));
      const user = needsSetup ? null : await getCurrentUser(db, req, secrets);
      return jsonResponse({
        needsSetup,
        user: user ? { id: user.id, username: user.username, isAdmin: Boolean(user.is_admin) } : null,
      });
    }

    // POST /api/setup
    if (method === "POST" && path === "/api/setup") {
      if (await hasUsers(db)) {
        throw new HttpError(403, "Setup has already been completed.");
      }
      const body = await req.json();
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const confirm = String(body.confirm_password || "");
      if (!username) throw new HttpError(400, "Username is required.");
      if (username.length > 80) throw new HttpError(400, "Username must be 80 characters or fewer.");
      if (password.length < MIN_PASSWORD_LENGTH) {
        throw new HttpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      }
      if (password !== confirm) throw new HttpError(400, "Passwords do not match.");

      const rows = await db.sql`
        INSERT INTO users (username, password_hash, is_admin, active)
        VALUES (${username}, ${hashPassword(password)}, ${true}, ${true})
        RETURNING id, username, is_admin
      `;
      const created = rows[0];
      const token = signSessionToken(created.id, secrets.sessionSecret);
      return jsonResponse(
        {
          user: { id: created.id, username: created.username, isAdmin: Boolean(created.is_admin) },
          message: "Administrator account created. Welcome!",
        },
        201,
        { "Set-Cookie": makeSessionCookie(token, req) }
      );
    }

    // POST /api/login
    if (method === "POST" && path === "/api/login") {
      const body = await req.json();
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const rows = await db.sql`
        SELECT id, username, password_hash, is_admin, active
        FROM users WHERE username = ${username} LIMIT 1
      `;
      const u = rows[0];
      if (!u || !u.active || !verifyPassword(password, u.password_hash)) {
        throw new HttpError(401, "Incorrect username or password.");
      }
      const token = signSessionToken(u.id, secrets.sessionSecret);
      return jsonResponse(
        { user: { id: u.id, username: u.username, isAdmin: Boolean(u.is_admin) } },
        200,
        { "Set-Cookie": makeSessionCookie(token, req) }
      );
    }

    // POST /api/logout
    if (method === "POST" && path === "/api/logout") {
      return jsonResponse({ ok: true }, 200, { "Set-Cookie": makeSessionCookie("", req, true) });
    }

    // All routes below require authenticated user
    const user = await getCurrentUser(db, req, secrets);
    requireUser(user);

    // GET /api/room-bookings
    if (method === "GET" && path === "/api/room-bookings") {
      const excludeIdRaw = url.searchParams.get("excludeId");
      const excludeId = excludeIdRaw ? Number(excludeIdRaw) : null;
      const rows =
        excludeId && Number.isInteger(excludeId)
          ? await db.sql`
              SELECT room_number AS room, name,
                TO_CHAR(check_in, 'YYYY-MM-DD"T"HH24:MI') AS check_in,
                TO_CHAR(check_out, 'YYYY-MM-DD"T"HH24:MI') AS check_out
              FROM people
              WHERE room_number IS NOT NULL AND room_number <> '' AND id <> ${excludeId}
            `
          : await db.sql`
              SELECT room_number AS room, name,
                TO_CHAR(check_in, 'YYYY-MM-DD"T"HH24:MI') AS check_in,
                TO_CHAR(check_out, 'YYYY-MM-DD"T"HH24:MI') AS check_out
              FROM people
              WHERE room_number IS NOT NULL AND room_number <> ''
            `;
      return jsonResponse({
        roomsByFloor: ROOMS_BY_FLOOR,
        bookings: rows.map((r) => ({
          room: r.room,
          name: r.name,
          check_in: r.check_in,
          check_out: r.check_out,
          window: formatBookingWindow(r.check_in, r.check_out),
        })),
      });
    }

    // GET /api/people
    if (method === "GET" && path === "/api/people") {
      const q = (url.searchParams.get("q") || "").trim();
      const pattern = `%${q}%`;
      const totalRows = await db.sql`SELECT COUNT(*)::int AS count FROM people`;
      const docTotalRows = await db.sql`SELECT COUNT(*)::int AS count FROM documents`;
      const rows = q
        ? await db.sql`
            SELECT p.id, p.name, p.phone, p.room_number, p.num_people, p.payment_method,
              (SELECT COUNT(*)::int FROM documents d WHERE d.person_id = p.id AND d.category <> 'payment_screenshot') AS doc_count,
              (SELECT ARRAY_AGG(m.aadhaar_last4 ORDER BY m.slot) FROM person_members m WHERE m.person_id = p.id AND m.aadhaar_last4 IS NOT NULL) AS last4_list
            FROM people p
            WHERE p.name ILIKE ${pattern}
               OR p.phone ILIKE ${pattern}
               OR COALESCE(p.room_number, '') ILIKE ${pattern}
               OR EXISTS (
                 SELECT 1 FROM person_members m
                 WHERE m.person_id = p.id AND m.aadhaar_last4 ILIKE ${pattern}
               )
            ORDER BY p.created_at DESC
            LIMIT 500
          `
        : await db.sql`
            SELECT p.id, p.name, p.phone, p.room_number, p.num_people, p.payment_method,
              (SELECT COUNT(*)::int FROM documents d WHERE d.person_id = p.id AND d.category <> 'payment_screenshot') AS doc_count,
              (SELECT ARRAY_AGG(m.aadhaar_last4 ORDER BY m.slot) FROM person_members m WHERE m.person_id = p.id AND m.aadhaar_last4 IS NOT NULL) AS last4_list
            FROM people p
            ORDER BY p.created_at DESC
            LIMIT 500
          `;
      return jsonResponse({
        total: totalRows[0].count,
        docs: docTotalRows[0].count,
        people: rows.map((r) => ({
          id: r.id,
          name: r.name,
          phone: r.phone,
          roomNumber: r.room_number,
          numPeople: r.num_people || 1,
          paymentMethod: r.payment_method === "online" ? "online" : "cash",
          docCount: r.doc_count || 0,
          aadhaarLast4List: Array.isArray(r.last4_list) ? r.last4_list : [],
        })),
      });
    }

    // POST /api/people
    if (method === "POST" && path === "/api/people") {
      return await handleSavePerson(db, req, secrets, user, null);
    }

    // /api/people/:id
    const personMatch = path.match(/^\/api\/people\/(\d+)$/);
    if (personMatch) {
      const personId = Number(personMatch[1]);
      if (method === "GET") {
        const rows = await db.sql`
          SELECT id, name, phone, address, notes, room_number, num_people, payment_method,
            TO_CHAR(check_in, 'YYYY-MM-DD"T"HH24:MI') AS check_in,
            TO_CHAR(check_out, 'YYYY-MM-DD"T"HH24:MI') AS check_out,
            created_at
          FROM people WHERE id = ${personId} LIMIT 1
        `;
        if (!rows.length) throw new HttpError(404, "Record not found.");
        const p = rows[0];
        const members = await db.sql`
          SELECT slot, aadhaar_encrypted, aadhaar_last4
          FROM person_members WHERE person_id = ${personId} ORDER BY slot
        `;
        const docs = await db.sql`
          SELECT id, original_name, category, member_slot, uploaded_at
          FROM documents WHERE person_id = ${personId} ORDER BY uploaded_at, id
        `;
        return jsonResponse({
          id: p.id,
          name: p.name,
          phone: p.phone,
          address: p.address || "",
          notes: p.notes || "",
          roomNumber: p.room_number || "",
          numPeople: p.num_people || 1,
          paymentMethod: p.payment_method === "online" ? "online" : "cash",
          checkIn: p.check_in || "",
          checkOut: p.check_out || "",
          createdAt: p.created_at,
          members: members
            .filter((m) => m.aadhaar_last4)
            .map((m) => ({
              slot: m.slot,
              last4: m.aadhaar_last4,
              full: decryptAadhaar(m.aadhaar_encrypted, secrets.encryptionKey),
            })),
          paymentScreenshots: docs
            .filter((d) => d.category === "payment_screenshot")
            .map((d) => ({
              id: d.id,
              originalName: d.original_name,
              uploadedAt: d.uploaded_at,
            })),
          documents: docs
            .filter((d) => d.category !== "payment_screenshot")
            .map((d) => ({
              id: d.id,
              originalName: d.original_name,
              memberSlot: d.member_slot,
              uploadedAt: d.uploaded_at,
            })),
        });
      }
      if (method === "POST" || method === "PUT") {
        return await handleSavePerson(db, req, secrets, user, personId);
      }
      if (method === "DELETE") {
        const docs = await db.sql`SELECT blob_key FROM documents WHERE person_id = ${personId}`;
        const deleted = await db.sql`DELETE FROM people WHERE id = ${personId} RETURNING id`;
        if (!deleted.length) throw new HttpError(404, "Record not found.");
        if (docs.length > 0) {
          await deleteBlobsQuietly(
            getUploadStore(),
            docs.map((d) => d.blob_key)
          );
        }
        return jsonResponse({ message: "Record deleted." });
      }
    }

    // /api/documents/:id
    const docMatch = path.match(/^\/api\/documents\/(\d+)$/);
    if (docMatch) {
      const docId = Number(docMatch[1]);
      if (method === "GET") {
        const rows = await db.sql`
          SELECT original_name, blob_key, content_type FROM documents WHERE id = ${docId} LIMIT 1
        `;
        if (!rows.length) throw new HttpError(404, "Document not found.");
        const doc = rows[0];
        const store = getUploadStore();
        const data = await store.get(doc.blob_key, { type: "arrayBuffer" });
        if (data === null) throw new HttpError(404, "File data not found.");
        const inline = url.searchParams.get("inline") === "1";
        const disposition = `${inline ? "inline" : "attachment"}; filename="${doc.original_name.replace(/"/g, "")}"`;
        return new Response(data, {
          status: 200,
          headers: {
            "Content-Type": doc.content_type || "application/octet-stream",
            "Content-Disposition": disposition,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (method === "DELETE") {
        const rows = await db.sql`
          DELETE FROM documents WHERE id = ${docId} RETURNING blob_key, category
        `;
        if (!rows.length) throw new HttpError(404, "Document not found.");
        await deleteBlobsQuietly(getUploadStore(), [rows[0].blob_key]);
        return jsonResponse({
          message: rows[0].category === "payment_screenshot" ? "Payment proof deleted." : "Document deleted.",
        });
      }
    }

    // GET /api/export.csv
    if (method === "GET" && path === "/api/export.csv") {
      const rows = await db.sql`
        SELECT p.id, p.name, p.phone, p.address, p.room_number, p.num_people, p.payment_method,
          TO_CHAR(p.check_in, 'YYYY-MM-DD HH24:MI') AS check_in,
          TO_CHAR(p.check_out, 'YYYY-MM-DD HH24:MI') AS check_out,
          TO_CHAR(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
          (SELECT ARRAY_AGG(m.aadhaar_last4 ORDER BY m.slot) FROM person_members m WHERE m.person_id = p.id AND m.aadhaar_last4 IS NOT NULL) AS last4_list
        FROM people p
        ORDER BY p.id
      `;
      const lines = [
        [
          "Record ID",
          "Name",
          "Phone",
          "Aadhaar (last 4 digits only)",
          "Address",
          "Created",
          "Room Number",
          "Number of People",
          "Check-in",
          "Check-out",
          "Payment Status",
        ]
          .map(csvCell)
          .join(","),
      ];
      for (const r of rows) {
        lines.push(
          [
            r.id,
            r.name,
            r.phone,
            Array.isArray(r.last4_list) ? r.last4_list.join(", ") : "",
            r.address || "",
            r.created_at || "",
            r.room_number || "",
            r.num_people || 1,
            r.check_in || "",
            r.check_out || "",
            r.payment_method === "online" ? "Online Payment" : "Cash",
          ]
            .map(csvCell)
            .join(",")
        );
      }
      return new Response("\uFEFF" + lines.join("\r\n"), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="people_records.csv"',
          "Cache-Control": "no-store",
        },
      });
    }

    // Admin User Management
    if (path === "/api/users") {
      requireAdmin(user);
      if (method === "GET") {
        const rows = await db.sql`
          SELECT id, username, is_admin, active FROM users ORDER BY id
        `;
        return jsonResponse({
          users: rows.map((u) => ({
            id: u.id,
            username: u.username,
            isAdmin: Boolean(u.is_admin),
            active: Boolean(u.active),
          })),
        });
      }
      if (method === "POST") {
        const body = await req.json();
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        const isAdmin = Boolean(body.isAdmin);
        if (!username) throw new HttpError(400, "Username is required.");
        if (username.length > 80) throw new HttpError(400, "Username must be 80 characters or fewer.");
        if (password.length < MIN_PASSWORD_LENGTH) {
          throw new HttpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        }
        const exists = await db.sql`SELECT id FROM users WHERE username = ${username} LIMIT 1`;
        if (exists.length) throw new HttpError(409, "That username already exists.");
        await db.sql`
          INSERT INTO users (username, password_hash, is_admin, active)
          VALUES (${username}, ${hashPassword(password)}, ${isAdmin}, ${true})
        `;
        return jsonResponse({ message: `User '${username}' created.` }, 201);
      }
    }

    const userToggleMatch = path.match(/^\/api\/users\/(\d+)\/toggle$/);
    if (userToggleMatch && method === "POST") {
      requireAdmin(user);
      const targetId = Number(userToggleMatch[1]);
      if (targetId === user.id) {
        throw new HttpError(400, "You cannot deactivate your own account.");
      }
      const rows = await db.sql`
        UPDATE users SET active = NOT active WHERE id = ${targetId} RETURNING username, active
      `;
      if (!rows.length) throw new HttpError(404, "User not found.");
      const status = rows[0].active ? "activated" : "deactivated";
      return jsonResponse({ message: `User '${rows[0].username}' ${status}.` });
    }

    const userDeleteMatch = path.match(/^\/api\/users\/(\d+)$/);
    if (userDeleteMatch && method === "DELETE") {
      requireAdmin(user);
      const targetId = Number(userDeleteMatch[1]);
      const isSelf = targetId === user.id;
      const rows = await db.sql`DELETE FROM users WHERE id = ${targetId} RETURNING username`;
      if (!rows.length) throw new HttpError(404, "User not found.");
      const remaining = await hasUsers(db);
      if (isSelf) {
        return jsonResponse(
          {
            message: `Your account '${rows[0].username}' has been deleted.`,
            loggedOut: true,
            needsSetup: !remaining,
          },
          200,
          { "Set-Cookie": makeSessionCookie("", req, true) }
        );
      }
      return jsonResponse({ message: `User '${rows[0].username}' has been deleted.` });
    }

    throw new HttpError(404, "API route not found.");
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("API error:", err);
    return jsonResponse({ error: "Server error. Please try again." }, 500);
  }
};

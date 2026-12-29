const { MongoClient } = require("mongodb");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI_COVER || process.env.MONGO_URI;
const DB_NAME = process.env.MONGO_DB_NAME || "coverloop";

const LEAD_COLLECTION = process.env.LEADS_COLLECTION || "payme";
const RESPONSE_COLLECTION =
  process.env.SPHEETI_RESPONSE_COLLECTION || "spheeti_dispatches";

const LEAD_API_URL =
  process.env.SPHEETI_LEAD_URL ||
  "https://createlead.apps.spheetifintech.com/Production";
const OFFER_API_URL =
  process.env.SPHEETI_OFFER_URL ||
  "https://getoffer.apps.spheetifintech.com/Production";
const API_TOKEN =
  process.env.SPHEETI_API_TOKEN || "fdd1e6b3-b86d-4ef4-9874-ee1d7b02a7ce";

const LENDER_NAME = "spheeti";
const ENABLE_OFFER_PRECHECK = process.env.ENABLE_OFFER_PRECHECK !== "false";
const REQUIRE_PINCODE_XLSX = process.env.REQUIRE_PINCODE_XLSX === "true";
const COOLDOWN_DAYS = Number(process.env.SPHEETI_COOLDOWN_DAYS || 45);

// ------------ PINCODE LIST + EXCEL ------------ //
function resolvePincodeFilePath() {
  const envPath = (process.env.PINCODE_XLSX_PATH || "").trim();
  if (envPath) {
    return path.isAbsolute(envPath) ? envPath : path.join(__dirname, envPath);
  }
  return path.join(__dirname, "xlsx", "spheti.xlsx");
}

const PINCODE_FILE_PATH = resolvePincodeFilePath();

// Yahan apni hardcoded / fallback serviceable pincode list add/edit karein
const PINCODE_LIST = [
  "110001",
  "110002",
  "122001",
  "125050",
  "201301",
  "302001",
  "400001",
  "560001",
];

function normalizePincode(raw) {
  const val = String(raw ?? "").replace(/\.0$/, "").trim();
  return /^[1-9][0-9]{5}$/.test(val) ? val : null;
}

function loadValidPincodes() {
  const pincodes = new Set();

  for (const pin of PINCODE_LIST) {
    const norm = normalizePincode(pin);
    if (norm) pincodes.add(norm);
  }

  try {
    if (!fs.existsSync(PINCODE_FILE_PATH)) {
      if (REQUIRE_PINCODE_XLSX) {
        throw new Error(`Pincode file missing: ${PINCODE_FILE_PATH}`);
      }
      console.log(
        `⚠️ Pincode XLSX not found (${PINCODE_FILE_PATH}). Using PINCODE_LIST (${pincodes.size}).`
      );
      return pincodes;
    }

    const workbook = XLSX.readFile(PINCODE_FILE_PATH);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      for (const cell of row) {
        const norm = normalizePincode(cell);
        if (norm) pincodes.add(norm);
      }
    }

    console.log(
      `✅ Loaded ${pincodes.size} valid pincodes from ${PINCODE_FILE_PATH}.`
    );
    return pincodes;
  } catch (error) {
    console.error(`❌ Error loading pincode file: ${error.message}`);
    if (REQUIRE_PINCODE_XLSX) throw error;
    return pincodes;
  }
}

const allowedPincodes = loadValidPincodes();

// ------------ CONTROL ------------ //
const MAX_LEADS = Number(process.env.MAX_LEADS || 5000000);
const BATCH_SIZE = Number(process.env.BATCH_SIZE || 10);
const MAX_WORKERS = Number(process.env.MAX_WORKERS || 5);
const REQUEST_TIMEOUT = Number(process.env.REQUEST_TIMEOUT_MS || 15000);
const BATCH_DELAY = Number(process.env.REQUEST_DELAY_MS || 1050); // ~57 req/min
const IDLE_POLL_MS = Number(process.env.IDLE_POLL_MS || 30000);
const LOOP_MODE = process.env.LOOP_MODE === "true";
const MAX_RETRIES = 3;

// ---------------- LOGGING ---------------- //
function log(level, message) {
  const timestamp = new Date().toISOString();
  console.log(`${timestamp} - ${level} - ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const maskPan = (pan = "") =>
  pan.length === 10 ? `${pan.slice(0, 2)}******${pan.slice(8)}` : "INVALID";

// ---------------- MONGO ---------------- //
let client;
let leadCol;
let responseCol;

async function connectMongo() {
  if (!MONGO_URI)
    throw new Error("MONGO_URI_COVER or MONGO_URI missing in .env");
  client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  leadCol = db.collection(LEAD_COLLECTION);
  responseCol = db.collection(RESPONSE_COLLECTION);

  await responseCol
    .createIndex({ internalLeadId: 1 }, { unique: true, sparse: true })
    .catch(() => {});
  await responseCol
    .createIndex({ panNumber: 1, cooldownUntil: 1 })
    .catch(() => {});
  log("INFO", "✅ MongoDB Connected Successfully");
}

// ---------------- HELPERS ---------------- //
function splitName(doc) {
  if (!doc) return ["", ""];

  let firstName = String(doc.firstName || doc.first_name || "").trim();
  let lastName = String(doc.lastName || doc.last_name || "").trim();

  if (!firstName && doc.name) {
    const parts = String(doc.name).trim().split(/\s+/).filter(Boolean);
    firstName = parts[0] || "";
    lastName = parts.slice(1).join(" ") || parts[0] || "";
  }

  return [firstName, lastName];
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDob(rawDob) {
  if (!rawDob) return null;

  if (rawDob instanceof Date && !isNaN(rawDob)) {
    return `${pad2(rawDob.getUTCDate())}-${pad2(
      rawDob.getUTCMonth() + 1
    )}-${rawDob.getUTCFullYear()}`;
  }

  if (typeof rawDob === "string") {
    let s = rawDob.trim();
    if (s.includes("T")) s = s.split("T")[0];

    if (/^(0[1-9]|[12][0-9]|3[01])-(0[1-9]|1[0-2])-\d{4}$/.test(s)) return s;

    const iso = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
    if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`;

    const slash = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (slash) return `${slash[1]}-${slash[2]}-${slash[3]}`;
  }

  return null;
}

function mapEmploymentType(doc) {
  const rawEmp = String(
    doc.employmentType ||
      doc.employment_type ||
      doc.employment ||
      doc.occupation ||
      ""
  )
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, "");

  if (rawEmp.includes("self")) return "selfEmployed";
  if (rawEmp.includes("sal")) return "salaried";
  return "";
}

function mapLeadDoc(doc) {
  const [firstName, lastName] = splitName(doc);
  const mobileNumber = String(
    doc.mobileNumber || doc.mobile || doc.phone || ""
  )
    .replace(/\D/g, "")
    .slice(-10);
  const panNumber = String(doc.panNumber || doc.pan || "").trim().toUpperCase();
  const pincode = normalizePincode(doc.pincode || doc.pinCode) || "";
  const employmentType = mapEmploymentType(doc);
  const companyName = String(
    doc.companyName || doc.company_name || doc.employer || ""
  ).trim();
  const netInHandSalary = Number(
    String(
      doc.netInHandSalary ||
        doc.salary ||
        doc.monthlyIncome ||
        doc.income ||
        0
    ).replace(/,/g, "")
  );

  return {
    firstName,
    lastName,
    mobileNumber,
    email: String(doc.email || "").trim().toLowerCase(),
    dob: formatDob(doc.dob || doc.dateOfBirth),
    city: String(doc.city || "").trim(),
    pincode,
    panNumber,
    employmentType,
    companyName,
    netInHandSalary,
  };
}

function validateMappedLead(m) {
  const errors = [];
  if (!m.firstName) errors.push("firstName");
  if (!m.lastName) errors.push("lastName");
  if (!/^[6-9][0-9]{9}$/.test(m.mobileNumber)) errors.push("mobileNumber");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email)) errors.push("email");
  if (
    !m.dob ||
    !/^(0[1-9]|[12][0-9]|3[01])-(0[1-9]|1[0-2])-\d{4}$/.test(m.dob)
  ) {
    errors.push("dob");
  }
  if (!m.city) errors.push("city");
  if (!/^[1-9][0-9]{5}$/.test(m.pincode)) errors.push("pincode");
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(m.panNumber)) errors.push("panNumber");
  if (!["salaried", "selfEmployed"].includes(m.employmentType)) {
    errors.push("employmentType");
  }

  if (m.employmentType === "salaried") {
    if (!m.companyName) errors.push("companyName");
    if (!Number.isFinite(m.netInHandSalary) || m.netInHandSalary <= 0) {
      errors.push("netInHandSalary");
    }
  }

  return { isValid: errors.length === 0, errors };
}

function shouldSkip(lead, mapped) {
  if (Array.isArray(lead.processed)) {
    const already = lead.processed.some((entry) =>
      String(entry).toLowerCase().startsWith(LENDER_NAME.toLowerCase())
    );
    if (already) return "ALREADY_PROCESSED";
  }

  const { isValid, errors } = validateMappedLead(mapped);
  if (!isValid) return `INVALID_${errors.join("_").toUpperCase()}`;

  if (allowedPincodes.size > 0 && !allowedPincodes.has(mapped.pincode)) {
    return "EXCLUDED_PINCODE";
  }

  return false;
}

// ---------------- PAYLOAD ---------------- //
function buildPayload(mapped) {
  const payload = {
    firstName: mapped.firstName,
    lastName: mapped.lastName,
    mobileNumber: mapped.mobileNumber,
    email: mapped.email,
    dob: mapped.dob,
    city: mapped.city,
    pincode: mapped.pincode,
    panNumber: mapped.panNumber,
    employmentType: mapped.employmentType,
  };

  if (mapped.employmentType === "salaried") {
    payload.companyName = mapped.companyName;
    payload.netInHandSalary = Math.round(mapped.netInHandSalary);
  }

  return payload;
}

// ---------------- API CALLS ---------------- //
const apiClient = axios.create({
  timeout: REQUEST_TIMEOUT,
  headers: {
    "Content-Type": "application/json",
    apiToken: API_TOKEN,
  },
  validateStatus: () => true,
});

async function postWithRetry(url, body) {
  for (let i = 1; i <= MAX_RETRIES; i++) {
    try {
      const res = await apiClient.post(url, body);
      if (res.status < 500) return res;
      log("WARN", `HTTP ${res.status} attempt ${i}/${MAX_RETRIES} on ${url}`);
    } catch (err) {
      log("WARN", `Network error attempt ${i}/${MAX_RETRIES}: ${err.message}`);
    }
    if (i < MAX_RETRIES) await sleep(1000 * Math.pow(2, i - 1));
  }
  return null;
}

async function markLeadProcessed(leadId, tag) {
  await leadCol.updateOne({ _id: leadId }, { $addToSet: { processed: tag } });
}

// ---------------- WORKER ---------------- //
async function sendLead(lead) {
  const mapped = mapLeadDoc(lead);
  const tag = `[Lead:${lead._id} | PAN:${maskPan(mapped.panNumber)}]`;
  console.log(
    "Processing Spheeti lead:",
    mapped.firstName,
    "Pin:",
    mapped.pincode
  );

  // 45-Day PAN Cooldown check
  const activeCooldown = await responseCol.findOne({
    panNumber: mapped.panNumber,
    cooldownUntil: { $gt: new Date() },
  });
  if (activeCooldown) {
    await responseCol
      .updateOne(
        { internalLeadId: lead._id },
        {
          $setOnInsert: {
            internalLeadId: lead._id,
            panNumber: mapped.panNumber,
            mobileNumber: mapped.mobileNumber,
            employmentType: mapped.employmentType,
            status: "SKIPPED_COOLDOWN_45D",
            errorMessage: "45-day PAN cooldown",
            createdAt: new Date().toISOString().slice(0, 10),
          },
        },
        { upsert: true }
      )
      .catch(() => {});
    await markLeadProcessed(lead._id, `${LENDER_NAME}: skipped_COOLDOWN_45D`);
    return;
  }

  // Optional Offer Pre-Check
  if (ENABLE_OFFER_PRECHECK) {
    const offerBody =
      mapped.employmentType === "salaried"
        ? {
            employmentType: "salaried",
            salary: Math.round(mapped.netInHandSalary),
          }
        : { employmentType: "selfEmployed" };

    const offerRes = await postWithRetry(OFFER_API_URL, offerBody);
    if (offerRes?.status === 401) {
      throw new Error("CRITICAL 401 on Offer API — Stopping worker!");
    }
    if (offerRes?.status === 200) {
      const ok =
        offerRes.data?.success === true &&
        Array.isArray(offerRes.data?.offers) &&
        offerRes.data.offers.length > 0;
      if (!ok) {
        await responseCol.updateOne(
          { internalLeadId: lead._id },
          {
            $set: {
              internalLeadId: lead._id,
              panNumber: mapped.panNumber,
              mobileNumber: mapped.mobileNumber,
              employmentType: mapped.employmentType,
              status: "SKIPPED_OFFER_INELIGIBLE",
              httpStatus: 200,
              errorMessage: offerRes.data?.message || "Ineligible",
              api_response: offerRes.data,
              createdAt: new Date().toISOString().slice(0, 10),
            },
          },
          { upsert: true }
        );
        await markLeadProcessed(
          lead._id,
          `${LENDER_NAME}: skipped_OFFER_INELIGIBLE`
        );
        await sleep(BATCH_DELAY);
        return;
      }
    }
    await sleep(BATCH_DELAY);
  }

  // Lead Push
  const payload = buildPayload(mapped);
  const res = await postWithRetry(LEAD_API_URL, payload);

  if (!res) {
    await responseCol.updateOne(
      { internalLeadId: lead._id },
      {
        $set: {
          internalLeadId: lead._id,
          panNumber: mapped.panNumber,
          mobileNumber: mapped.mobileNumber,
          employmentType: mapped.employmentType,
          status: "FAILED_5XX",
          httpStatus: 503,
          errorMessage: "Max retries exceeded",
          createdAt: new Date().toISOString().slice(0, 10),
        },
      },
      { upsert: true }
    );
    await markLeadProcessed(lead._id, `${LENDER_NAME}_failed_503`);
    return;
  }

  if (res.status === 401) {
    throw new Error("CRITICAL 401 on Lead API — Stopping worker!");
  }

  const cooldownUntil = new Date(
    Date.now() + COOLDOWN_DAYS * 24 * 60 * 60 * 1000
  );

  if (res.status === 200 && res.data?.id && res.data?.redirectUrl) {
    await responseCol.updateOne(
      { internalLeadId: lead._id },
      {
        $set: {
          internalLeadId: lead._id,
          panNumber: mapped.panNumber,
          mobileNumber: mapped.mobileNumber,
          employmentType: mapped.employmentType,
          spheetiLeadId: res.data.id,
          redirectUrl: res.data.redirectUrl,
          loanOffers: Array.isArray(res.data.loanOffers)
            ? res.data.loanOffers
            : [],
          status: "SUCCESS",
          httpStatus: 200,
          api_response: res.data,
          cooldownUntil,
          createdAt: new Date().toISOString().slice(0, 10),
        },
      },
      { upsert: true }
    );
    await markLeadProcessed(lead._id, LENDER_NAME);
    log("INFO", `${tag} SUCCESS | SpheetiID=${res.data.id}`);
  } else {
    const errMsg = res.data?.message || JSON.stringify(res.data);
    const isCooldown = /45\s*days|re-application/i.test(errMsg);

    await responseCol.updateOne(
      { internalLeadId: lead._id },
      {
        $set: {
          internalLeadId: lead._id,
          panNumber: mapped.panNumber,
          mobileNumber: mapped.mobileNumber,
          employmentType: mapped.employmentType,
          status: isCooldown ? "SKIPPED_COOLDOWN_45D" : "FAILED_4XX",
          httpStatus: res.status,
          errorMessage: errMsg,
          api_response: res.data,
          ...(isCooldown ? { cooldownUntil } : {}),
          createdAt: new Date().toISOString().slice(0, 10),
        },
      },
      { upsert: true }
    );
    await markLeadProcessed(
      lead._id,
      isCooldown
        ? `${LENDER_NAME}: skipped_COOLDOWN_45D`
        : `${LENDER_NAME}_failed_${res.status}`
    );
    log("WARN", `${tag} HTTP ${res.status}: ${errMsg}`);
  }

  await sleep(BATCH_DELAY);
}

// ---------------- CONCURRENCY HELPER ---------------- //
async function runWithConcurrencyLimit(items, limit, fn) {
  let successCount = 0;
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      if (currentIndex >= items.length) break;

      const currentItem = items[currentIndex];
      try {
        await fn(currentItem);
        successCount++;
      } catch (e) {
        log("ERROR", `FAILED → ${e.message}`);
        if (e.message.includes("CRITICAL 401")) throw e;
      }
    }
  }

  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);
  return successCount;
}

async function processBatch(batch) {
  return runWithConcurrencyLimit(batch, MAX_WORKERS, (lead) => sendLead(lead));
}

// ---------------- MAIN PROCESS ---------------- //
async function processLeads() {
  log("INFO", "🔍 Fetching unprocessed leads from MongoDB...");

  const query = {
    $or: [
      { processed: { $exists: false } },
      { processed: { $regex: `^((?!${LENDER_NAME}).)*$`, $options: "i" } },
    ],
  };

  const cursor = leadCol.find(query).limit(MAX_LEADS);

  let total = 0;
  let processed = 0;
  let skipped = 0;
  let batch = [];
  let skippedBulkOps = [];

  for await (const lead of cursor) {
    total++;

    if (total % 1000 === 0) {
      log(
        "INFO",
        `Scanned ${total} records... (Queue for API: ${batch.length}, Total Skipped: ${skipped})`
      );
    }

    const mapped = mapLeadDoc(lead);
    const skipReason = shouldSkip(lead, mapped);

    if (skipReason) {
      if (skipReason === "ALREADY_PROCESSED") continue;

      skipped++;
      skippedBulkOps.push({
        updateOne: {
          filter: { _id: lead._id },
          update: {
            $addToSet: { processed: `${LENDER_NAME}: skipped_${skipReason}` },
          },
        },
      });

      if (skippedBulkOps.length >= BATCH_SIZE) {
        await leadCol.bulkWrite(skippedBulkOps);
        skippedBulkOps = [];
      }
      continue;
    }

    batch.push(lead);

    if (batch.length === BATCH_SIZE) {
      log("INFO", `🚀 Processing batch of ${batch.length} leads to API...`);
      processed += await processBatch(batch);
      batch = [];
      await sleep(BATCH_DELAY);
    }
  }

  if (batch.length) {
    log("INFO", `🚀 Processing final batch of ${batch.length} leads to API...`);
    processed += await processBatch(batch);
  }

  if (skippedBulkOps.length > 0) {
    await leadCol.bulkWrite(skippedBulkOps);
    skippedBulkOps = [];
  }

  log("INFO", "----- SUMMARY -----");
  log("INFO", `TOTAL UNPROCESSED FETCHED : ${total}`);
  log("INFO", `PROCESSED (SUCCESS/API)   : ${processed}`);
  log("INFO", `TOTAL SKIPPED (UPDATED DB)  : ${skipped}`);
  return total;
}

// ---------------- RUN ---------------- //
async function main() {
  try {
    if (!API_TOKEN) {
      log("ERROR", "❌ Missing SPHEETI_API_TOKEN");
      return;
    }
    if (REQUIRE_PINCODE_XLSX && allowedPincodes.size === 0) {
      log("ERROR", "❌ No pincodes loaded. Aborting execution.");
      return;
    }

    await connectMongo();

    if (LOOP_MODE) {
      while (true) {
        const count = await processLeads();
        if (count === 0) await sleep(IDLE_POLL_MS);
      }
    } else {
      await processLeads();
    }
  } catch (err) {
    log("ERROR", `Fatal error: ${err.message}`);
    if (err.message.includes("CRITICAL 401")) process.exitCode = 1;
  } finally {
    if (client) {
      await client.close();
      log("INFO", "🔒 MongoDB connection closed");
    }
  }
}

main();
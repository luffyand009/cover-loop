const { MongoClient } = require("mongodb");
const axios = require("axios");
const path = require("path");
const XLSX = require("xlsx");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI_COVER;
const DB_NAME = "coverloop";

const LEAD_COLLECTION = "cashkuber";
const RESPONSE_COLLECTION = "keshva_paisaboxx";

const LEAD_API_URL =
  process.env.PAISABOXX_ENDPOINT ||
  "https://partners.paisaboxx.com/partner/lead-push";

const PARTNER_ID = process.env.PAISABOXX_PARTNER_ID || "1e539c4038";
const API_KEY =
  process.env.PAISABOXX_API_KEY ||
  "pk_live_MAxWSUDLL7ZSo1hlsygmED41j7B0w4ufZ0qoEJ-F0uG";

const LENDER_NAME = "paisaboxx";
const MIN_MONTHLY_SALARY = 18000;

// Set RETRY_FAILED=true in .env to re-run docs that only have paisaboxx_failed_*
const RETRY_FAILED = process.env.RETRY_FAILED === "true";

// ------------ OPTIONAL PINCODES FROM EXCEL ------------ //
const PINCODE_FILE_PATH = path.join(__dirname, "xlsx", "paisaboxx.xlsx");
const USE_PINCODE_FILTER = process.env.USE_PINCODE_FILTER === "true";

function loadValidPincodes() {
  if (!USE_PINCODE_FILTER) {
    return new Set();
  }

  try {
    const workbook = XLSX.readFile(PINCODE_FILE_PATH);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    const data = XLSX.utils.sheet_to_json(worksheet);
    const pincodes = new Set();

    data.forEach((row) => {
      const pinKey = Object.keys(row).find(
        (key) =>
          key.trim().toLowerCase() === "pincode" ||
          key.trim().toLowerCase() === "pin"
      );

      if (pinKey && row[pinKey]) {
        const cleanPin = String(row[pinKey]).trim();
        if (cleanPin) {
          pincodes.add(cleanPin);
        }
      }
    });

    console.log(`✅ Loaded ${pincodes.size} valid pincodes from Excel.`);
    return pincodes;
  } catch (error) {
    console.error(`❌ Error loading pincode file: ${error.message}`);
    return new Set();
  }
}

const allowedPincodes = loadValidPincodes();

// ------------ CONTROL ------------ //
const MAX_LEADS = 500000;
const BATCH_SIZE = 100;
const MAX_WORKERS = 7;
const REQUEST_TIMEOUT = 30000; // ms
const BATCH_DELAY = 1000; // ms

// ---------------- LOGGING ---------------- //
function log(level, message) {
  const timestamp = new Date().toISOString();
  console.log(`${timestamp} - ${level} - ${message}`);
}

// ---------------- MONGO ---------------- //
let client;
let leadCol;
let responseCol;

async function connectMongo() {
  client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  leadCol = db.collection(LEAD_COLLECTION);
  responseCol = db.collection(RESPONSE_COLLECTION);
  log("INFO", "✅ MongoDB Connected Successfully");
}

// ---------------- HELPERS ---------------- //
function splitName(doc) {
  if (!doc) return [null, null];

  const nameStr = (doc.name || "").trim();
  const dbLastName = (doc.last_name || "").trim();

  if (dbLastName) {
    return [nameStr || null, dbLastName];
  }

  const parts = nameStr.split(/\s+/).filter(Boolean);
  const first = parts[0] || null;
  const last = parts.length > 1 ? parts.slice(1).join(" ") : null;

  return [first, last];
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDobIso(dob) {
  if (!dob) return null;

  if (dob instanceof Date && !isNaN(dob)) {
    return `${dob.getUTCFullYear()}-${pad2(dob.getUTCMonth() + 1)}-${pad2(
      dob.getUTCDate()
    )}`;
  }

  if (typeof dob === "string") {
    let s = dob.trim();
    if (s.includes("T")) {
      s = s.split("T")[0];
    }

    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;

    m = s.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;

    m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;

    m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  }

  return null;
}

function mapGender(gender) {
  const g = String(gender || "").trim().toLowerCase();
  if (g === "male" || g === "m" || g === "0") return "Male";
  if (g === "female" || g === "f" || g === "1") return "Female";
  if (g === "other" || g === "2") return "Other";
  return null;
}

function mapEmploymentType(emp) {
  const e = String(emp || "").trim().toLowerCase();
  if (e === "salaried") return "Salaried";
  return null;
}

function mapReceivedSalary(mode) {
  const m = String(mode || "").trim().toLowerCase();
  if (m.includes("bank") || m.includes("neft") || m.includes("imps")) {
    return "Bank Transfer";
  }
  if (m.includes("cash")) return "Cash";
  if (m.includes("cheque") || m.includes("check")) return "Cheque";
  return "Bank Transfer";
}

function mapLoanPurpose(purpose) {
  const allowed = [
    "Personal expenses",
    "Travel",
    "Medical",
    "Education",
    "Home repairs",
    "Wedding",
  ];
  const p = String(purpose || "").trim();
  if (allowed.includes(p)) return p;
  return "Personal expenses";
}

function cleanOrNull(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  return str.length ? str : null;
}

function getProcessedEntries(lead) {
  if (!Array.isArray(lead.processed)) return [];
  return lead.processed.map((entry) => String(entry).trim().toLowerCase());
}

// Detailed shouldSkip logic with precise tagging
function shouldSkip(lead) {
  const entries = getProcessedEntries(lead);

  // Already accepted/pushed cleanly
  if (entries.includes(LENDER_NAME)) {
    return "ALREADY_PROCESSED";
  }

  // Only skip failed attempts when RETRY_FAILED is false
  if (
    !RETRY_FAILED &&
    entries.some((e) => e.startsWith(`${LENDER_NAME}_failed_`))
  ) {
    return "ALREADY_PROCESSED";
  }

  // 1. Mandatory fields check per Paisaboxx spec
  const phone = String(lead.phone || "").trim();
  const pan = String(lead.pan || "").trim().toUpperCase();

  if (!/^\d{10}$/.test(phone)) return "INVALID_MOBILE";
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan)) return "INVALID_PAN";

  // 2. Income Validation (18000 plus)
  const incomeVal = parseFloat(lead.income);
  if (Number.isNaN(incomeVal) || incomeVal < MIN_MONTHLY_SALARY) {
    return "LOW_INCOME";
  }

  // 3. Optional Excel Pincode Validation
  const leadPincode = String(lead.pincode || "").trim();
  if (
    USE_PINCODE_FILTER &&
    allowedPincodes.size > 0 &&
    (!/^\d{6}$/.test(leadPincode) || !allowedPincodes.has(leadPincode))
  ) {
    return "EXCLUDED_PINCODE";
  }

  return false;
}

// ---------------- PAYLOAD ---------------- //
function buildPayload(doc) {
  const [first, last] = splitName(doc);
  const dobIso = formatDobIso(doc.dob);
  const pin = String(doc.pincode || "").trim();

  const source = cleanOrNull(doc.source) || "covermantra";
  const campaign = cleanOrNull(doc.campaign) || "covermantra_lead_push";
  const campaignSource =
    cleanOrNull(doc.campaign_source) || "covermantra_lead_push";

  return {
    mobile: String(doc.phone).trim(),
    first_name: first,
    last_name: last,
    date_of_birth: dobIso,
    gender: mapGender(doc.gender),
    pancard_num: String(doc.pan).trim().toUpperCase(),
    email: cleanOrNull(doc.email),
    employer_name: cleanOrNull(doc.employer_name || doc.company_name),
    designation: cleanOrNull(doc.designation),
    employer_address: cleanOrNull(doc.employer_address),
    city: cleanOrNull(doc.city),
    state: cleanOrNull(doc.state),
    pin_code: /^\d{6}$/.test(pin) ? pin : null,
    salary_date: formatDobIso(doc.salary_date),
    monthly_salary: parseFloat(doc.income),
    employment_type: mapEmploymentType(doc.employment),
    received_salary: mapReceivedSalary(doc.received_salary),
    loan_purpose: mapLoanPurpose(doc.loan_purpose),
    source,
    campaign,
    campaign_source: campaignSource,
  };
}

// ---------------- WORKER ---------------- //
async function sendLead(lead) {
  const payload = buildPayload(lead);
  console.log("Sending payload for:", lead.name, "Pin:", lead.pincode);

  const headers = {
    "Content-Type": "application/json",
    "partner-id": PARTNER_ID,
    "api-key": API_KEY,
  };

  let apiResponse;
  let statusCode = null;
  let isSuccess = false;

  try {
    const res = await axios.post(LEAD_API_URL, payload, {
      headers,
      timeout: REQUEST_TIMEOUT,
    });
    statusCode = res.status;
    apiResponse = res.data;
    isSuccess =
      res.status === 200 &&
      (res.data?.data?.status === "ACCEPTED" ||
        res.data?.status === "success");
  } catch (axiosError) {
    isSuccess = false;

    if (axiosError.response) {
      statusCode = axiosError.response.status;
      apiResponse = axiosError.response.data;
      log(
        "WARN",
        `API Error [${statusCode}] for ${lead.name}: ${JSON.stringify(apiResponse)}`
      );
    } else if (axiosError.request) {
      statusCode = 408;
      apiResponse = {
        error: "No response received from lender API (Timeout/Network)",
      };
      log("ERROR", `Network Timeout/No Response for ${lead.name}`);
    } else {
      statusCode = 500;
      apiResponse = { error: axiosError.message };
      log("ERROR", `Request Setup Error for ${lead.name}: ${axiosError.message}`);
    }
  }

  try {
    await responseCol.insertOne({
      phone: lead.phone,
      pan: lead.pan,
      name: lead.name,
      pincode: lead.pincode,
      monthly_salary: payload.monthly_salary,
      status_code: statusCode,
      status: isSuccess ? "SUCCESS" : "FAILED",
      api_response: apiResponse,
      createdAt: new Date().toISOString().slice(0, 10),
    });
  } catch (dbError) {
    log("ERROR", `Failed to insert log in responseCol: ${dbError.message}`);
  }

  const processedTag = isSuccess
    ? LENDER_NAME
    : `${LENDER_NAME}_failed_${statusCode || "err"}`;

  try {
    const updateOp = isSuccess
      ? {
          $addToSet: { processed: LENDER_NAME },
          $pull: { processed: { $regex: `^${LENDER_NAME}_failed_` } },
        }
      : {
          $addToSet: { processed: processedTag },
        };

    await leadCol.updateOne({ _id: lead._id }, updateOp);
  } catch (dbError) {
    log(
      "ERROR",
      `Failed to update processed status in leadCol: ${dbError.message}`
    );
  }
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
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildLeadQuery() {
  if (RETRY_FAILED) {
    return {
      processed: { $ne: LENDER_NAME },
    };
  }

  return {
    $and: [
      { processed: { $ne: LENDER_NAME } },
      { processed: { $not: { $regex: `^${LENDER_NAME}_failed_`, $options: "i" } } },
    ],
  };
}

async function processLeads() {
  log(
    "INFO",
    `🔍 Fetching unprocessed leads from MongoDB (RETRY_FAILED=${RETRY_FAILED})...`
  );

  const cursor = leadCol.find(buildLeadQuery()).limit(MAX_LEADS);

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

    const skipReason = shouldSkip(lead);

    if (skipReason) {
      if (skipReason === "ALREADY_PROCESSED") continue;

      skipped++;
      const skipTag = `${LENDER_NAME}: skipped_${skipReason}`;

      skippedBulkOps.push({
        updateOne: {
          filter: { _id: lead._id },
          update: { $addToSet: { processed: skipTag } },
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
}

// ---------------- RUN ---------------- //
async function main() {
  try {
    if (!PARTNER_ID || !API_KEY) {
      log("ERROR", "❌ Missing PAISABOXX_PARTNER_ID or PAISABOXX_API_KEY");
      return;
    }

    if (USE_PINCODE_FILTER && allowedPincodes.size === 0) {
      log("ERROR", "❌ No pincodes loaded from Excel. Aborting execution.");
      return;
    }

    await connectMongo();
    await processLeads();
  } catch (err) {
    log("ERROR", `Fatal error: ${err.message}`);
  } finally {
    if (client) {
      await client.close();
      log("INFO", "🔒 MongoDB connection closed");
    }
  }
}

main();
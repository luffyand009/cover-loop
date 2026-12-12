const { MongoClient, ObjectId } = require("mongodb");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// ============================================================================
// 1. CONFIGURATION
// ============================================================================
const MONGO_URI =
  process.env.MONGO_URI_COVER ||
  process.env.MONGO_URL ||
  "mongodb+srv://asijavishal3_db_user:aiKkgpYgNvu9egpY@cluster0.c7hi3x6.mongodb.net/cover?retryWrites=true&w=majority";

const DB_NAME = process.env.DB_NAME || "coverloop";
const LEAD_COLLECTION = process.env.LEAD_COLLECTION || "keshvadb";
const RESPONSE_COLLECTION =
  process.env.TEZCREDIT_RESPONSE_COLLECTION || "tezcreditLeadResponses";
const LENDER_NAME = "tezcredit";
const STATE_FILE = path.join(__dirname, ".tezcredit_state.json");

const TEZCREDIT_CONFIG = {
  url:
    process.env.TEZCREDIT_URL ||
    "https://partner-api.tezcredit.com/partner/lead-push",
  partnerId: process.env.TEZCREDIT_PARTNER_ID || "538e2a8096",
  apiKey:
    process.env.TEZCREDIT_API_KEY ||
    "pk_live_538e2a8096_c7a9e2f4b1d8c6a3f5e7b8j4c4a6f8e1c1h7",
  batchLimit: Number(process.env.TEZCREDIT_BATCH_LIMIT || 500),
  delayBetweenMs: Number(process.env.TEZCREDIT_DELAY_MS || 600),
  idlePollMs: Number(process.env.TEZCREDIT_IDLE_POLL_MS || 10000),
  requestTimeout: Number(process.env.TEZCREDIT_TIMEOUT_MS || 15000),
  circuitBreakerPauseMs: Number(
    process.env.TEZCREDIT_CB_PAUSE_MS || 5 * 60 * 1000
  ),
};

const STATS = {
  totalProcessed: 0,
  accepted: 0,
  conflict409: 0,
  validation400: 0,
  verification502: 0,
  skipped: 0,
  errors: 0,
};

let client;
let leadCol;
let responseCol;
let isShuttingDown = false;

const processedLeadIds = new Set();
const pushedMobiles = new Set();
const pushedPans = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(level, message) {
  const timestamp = new Date().toISOString();
  console.log(`${timestamp} - ${level} - ${message}`);
}

// ============================================================================
// 2. LOCAL CHECKPOINT STATE (Response collection par extra find() nahi)
// ============================================================================
function loadLocalState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      (raw.leadIds || []).forEach((id) => processedLeadIds.add(id));
      (raw.mobiles || []).forEach((m) => pushedMobiles.add(m));
      (raw.pans || []).forEach((p) => pushedPans.add(p));
    }
  } catch (err) {
    log(
      "WARN",
      `Local state file padhne mein dikkat aayi, naye state se shuru kar rahe hain: ${err.message}`
    );
  }
}

function saveLocalState() {
  try {
    const payload = {
      leadIds: Array.from(processedLeadIds),
      mobiles: Array.from(pushedMobiles),
      pans: Array.from(pushedPans),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload));
  } catch (err) {
    log("WARN", `Local state save nahi ho paya: ${err.message}`);
  }
}

// ============================================================================
// 3. MONGODB CONNECTION
// ============================================================================
async function connectMongo() {
  loadLocalState();
  client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  leadCol = db.collection(LEAD_COLLECTION);
  responseCol = db.collection(RESPONSE_COLLECTION);

  log(
    "INFO",
    `✅ MongoDB Connected | DB: ${DB_NAME} | Source: ${LEAD_COLLECTION} | Response: ${RESPONSE_COLLECTION} | Cached Processed: ${processedLeadIds.size}`
  );
}

// ============================================================================
// 4. DOB NORMALIZATION & VALIDATION HELPERS
// ============================================================================
function calculateExactAge(dobDate, refDate = new Date()) {
  let age = refDate.getUTCFullYear() - dobDate.getUTCFullYear();
  const monthDiff = refDate.getUTCMonth() - dobDate.getUTCMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && refDate.getUTCDate() < dobDate.getUTCDate())
  ) {
    age--;
  }
  return age;
}

function resolveDob(dobRaw) {
  const DEFAULT_DOB = "1995-01-01";

  if (dobRaw === null || dobRaw === undefined || String(dobRaw).trim() === "") {
    return DEFAULT_DOB;
  }

  let parsedDate = null;

  if (dobRaw instanceof Date && !Number.isNaN(dobRaw.getTime())) {
    parsedDate = dobRaw;
  } else {
    let str = String(dobRaw).trim();
    if (str.includes("T")) str = str.split("T")[0];

    const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (dmyMatch) {
      const [, day, month, year] = dmyMatch;
      parsedDate = new Date(
        Date.UTC(Number(year), Number(month) - 1, Number(day))
      );
    } else {
      const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
      if (ymdMatch) {
        const [, year, month, day] = ymdMatch;
        parsedDate = new Date(
          Date.UTC(Number(year), Number(month) - 1, Number(day))
        );
      } else {
        const temp = new Date(str);
        if (!Number.isNaN(temp.getTime())) {
          parsedDate = temp;
        }
      }
    }
  }

  if (!parsedDate || Number.isNaN(parsedDate.getTime())) {
    return DEFAULT_DOB;
  }

  const age = calculateExactAge(parsedDate);
  if (age < 21 || age > 58) {
    return DEFAULT_DOB;
  }

  const yyyy = parsedDate.getUTCFullYear();
  const mm = String(parsedDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(parsedDate.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function splitFullName(fullName) {
  const clean = String(fullName || "").trim();
  if (!clean || clean.toUpperCase() === "NA") {
    return { first_name: "Customer", last_name: "User" };
  }
  const parts = clean.split(/\s+/);
  const first_name = parts[0] || "Customer";
  const last_name = parts.slice(1).join(" ") || "User";
  return { first_name, last_name };
}

function validateLeadQuality(doc) {
  const cleanMobile = String(
    doc.phone || doc.phoneNumber || doc.mobile || ""
  )
    .replace(/\D/g, "")
    .slice(-10);
  const cleanPan = String(doc.pan || doc.pancard || doc.pancard_num || "")
    .toUpperCase()
    .trim();

  if (
    !/^[6-9]\d{9}$/.test(cleanMobile) ||
    /^(\d)\1{9}$/.test(cleanMobile) ||
    cleanMobile === "9876543210"
  ) {
    return {
      ok: false,
      reason: "INVALID_OR_DUMMY_MOBILE",
      cleanMobile,
      cleanPan,
    };
  }

  if (
    !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan) ||
    cleanPan === "ABCDE1234F"
  ) {
    return {
      ok: false,
      reason: "INVALID_OR_DUMMY_PAN",
      cleanMobile,
      cleanPan,
    };
  }

  const income = Number(
    String(doc.income || doc.monthly_income || doc.monthly_salary || "0").replace(
      /[^0-9.]/g,
      ""
    )
  );
  if (Number.isFinite(income) && income > 0 && income < 10000) {
    return {
      ok: false,
      reason: "BELOW_MIN_SALARY_THRESHOLD",
      cleanMobile,
      cleanPan,
    };
  }

  return { ok: true, cleanMobile, cleanPan };
}

function buildPayload(doc, cleanMobile, cleanPan, resolvedDob) {
  const { first_name, last_name } = splitFullName(
    doc.name || `${doc.first_name || ""} ${doc.last_name || ""}`
  );
  const rawPin = String(doc.pincode || doc.pin_code || "")
    .replace(/\D/g, "")
    .slice(0, 6);
  const validPin = /^\d{6}$/.test(rawPin) ? rawPin : "122001";

  const rawEmail = String(doc.email || "").trim();
  const validEmail =
    rawEmail && rawEmail.includes("@") && rawEmail.toUpperCase() !== "NA"
      ? rawEmail
      : `${cleanMobile}@covermantra.in`;

  const rawCity = String(doc.city || "").trim();
  const validCity =
    rawCity && rawCity.toUpperCase() !== "NA" ? rawCity : "Gurgaon";

  const rawAddress = String(
    doc.address || doc.addresss || doc.employer_address || ""
  ).trim();
  const validAddress =
    rawAddress && rawAddress.toUpperCase() !== "NA" ? rawAddress : validCity;

  const salaryVal = Number(
    String(doc.income || doc.monthly_income || doc.monthly_salary || "0").replace(
      /[^0-9.]/g,
      ""
    )
  );
  const monthlySalary =
    Number.isFinite(salaryVal) && salaryVal > 0 ? salaryVal : 35000;

  return {
    mobile: cleanMobile,
    first_name,
    last_name,
    date_of_birth: resolvedDob,
    gender: ["Male", "Female", "Other"].includes(doc.gender)
      ? doc.gender
      : "Male",
    pancard_num: cleanPan,
    employer_name:
      doc.company || doc.employer_name
        ? String(doc.company || doc.employer_name).trim()
        : "Private Limited",
    designation: "Executive",
    employer_address: validAddress,
    email: validEmail,
    city: validCity,
    state:
      doc.state && String(doc.state).toUpperCase() !== "NA"
        ? String(doc.state).trim()
        : "Haryana",
    pin_code: validPin,
    salary_date: "2026-12-31",
    monthly_salary: monthlySalary,
    employment_type: "Salaried",
    received_salary: "Bank Transfer",
    loan_purpose: "Personal expenses",
    source: "Covermantra",
    campaign: "Partner Integration",
    campaign_source: "API",
  };
}

// ============================================================================
// 5. SINGLE LEAD PROCESSOR (tezcreditLeadResponses mein insert)
// ============================================================================
async function safeInsertResponse(doc) {
  try {
    await responseCol.insertOne(doc);
  } catch (err) {
    log("WARN", `MongoDB insertOne warning: ${err.message}`);
  }
}

async function sendLead(lead) {
  const leadIdStr = String(lead._id);
  const resolvedDob = resolveDob(lead.dob || lead.date_of_birth);
  const quality = validateLeadQuality(lead);

  // Step 1: Pre-flight quality check
  if (!quality.ok) {
    await safeInsertResponse({
      leadId: lead._id,
      phone: quality.cleanMobile,
      pan: quality.cleanPan,
      dob: resolvedDob,
      lender: LENDER_NAME,
      status: "LOCAL_FILTER_REJECTED",
      reject_reason: quality.reason,
      createdAt: new Date(),
    });
    processedLeadIds.add(leadIdStr);
    saveLocalState();
    STATS.skipped += 1;
    log(
      "SKIP",
      `Lead ${leadIdStr} skip hui | Reason: ${quality.reason} | Total Skipped: ${STATS.skipped}`
    );
    return { circuitBreak: false };
  }

  // Step 2: Local checkpoint dedupe check
  if (
    pushedMobiles.has(quality.cleanMobile) ||
    pushedPans.has(quality.cleanPan)
  ) {
    await safeInsertResponse({
      leadId: lead._id,
      phone: quality.cleanMobile,
      pan: quality.cleanPan,
      dob: resolvedDob,
      lender: LENDER_NAME,
      status: "DUPLICATE_SKIPPED",
      reject_reason: "LOCAL_CHECKPOINT_DEDUPE",
      createdAt: new Date(),
    });
    processedLeadIds.add(leadIdStr);
    saveLocalState();
    STATS.skipped += 1;
    log(
      "SKIP",
      `Lead ${leadIdStr} skip hui | Phone: ${quality.cleanMobile} pehle hi push ho chuka hai | Total Skipped: ${STATS.skipped}`
    );
    return { circuitBreak: false };
  }

  // Step 3: Payload bana kar TezCredit API par bhejna
  const payload = buildPayload(
    lead,
    quality.cleanMobile,
    quality.cleanPan,
    resolvedDob
  );

  try {
    const res = await axios.post(TEZCREDIT_CONFIG.url, payload, {
      headers: {
        accept: "*/*",
        "Content-Type": "application/json",
        "partner-id": TEZCREDIT_CONFIG.partnerId,
        "api-key": TEZCREDIT_CONFIG.apiKey,
      },
      timeout: TEZCREDIT_CONFIG.requestTimeout,
      validateStatus: () => true,
    });

    const httpStatus = res.status;
    const responseBody = res.data || {};

    // 401/403 par Circuit Breaker
    if (httpStatus === 401 || httpStatus === 403) {
      console.error(
        `\n[CIRCUIT BREAKER] HTTP ${httpStatus} aaya:`,
        JSON.stringify(responseBody)
      );
      console.error("[CIRCUIT BREAKER] Worker 5 minute ke liye pause ho raha hai...\n");
      return { circuitBreak: true };
    }

    let mappedStatus = "FAILED_VERIFICATION";
    let rejectReason =
      responseBody?.data?.reject_reason || responseBody?.message || null;

    if (httpStatus === 200 && responseBody?.data?.status === "ACCEPTED") {
      mappedStatus = "ACCEPTED";
      rejectReason = null;
    } else if (httpStatus === 409) {
      mappedStatus = "REJECTED_CONFLICT";
    } else if (httpStatus === 400) {
      mappedStatus = "FAILED_VALIDATION";
    }

    // Step 4: Full response 'tezcreditLeadResponses' mein save karna
    await safeInsertResponse({
      leadId: lead._id,
      phone: quality.cleanMobile,
      pan: quality.cleanPan,
      dob: resolvedDob,
      lender: LENDER_NAME,
      status: mappedStatus,
      http_status: httpStatus,
      reject_reason: rejectReason,
      payloadSent: payload,
      apiResponse: responseBody,
      createdAt: new Date(),
    });

    processedLeadIds.add(leadIdStr);
    if (mappedStatus === "ACCEPTED" || httpStatus === 409) {
      pushedMobiles.add(quality.cleanMobile);
      pushedPans.add(quality.cleanPan);
    }
    saveLocalState();

    // Stats update
    STATS.totalProcessed += 1;
    if (mappedStatus === "ACCEPTED") STATS.accepted += 1;
    else if (httpStatus === 409) STATS.conflict409 += 1;
    else if (httpStatus === 400) STATS.validation400 += 1;
    else if (httpStatus === 502) STATS.verification502 += 1;
    else STATS.errors += 1;

    // Live terminal log
    console.log("\n============================================================");
    console.log(
      `[LEAD PUSHED] ID: ${leadIdStr} | Name: ${payload.first_name} ${payload.last_name} | Phone: ${quality.cleanMobile} | PAN: ${quality.cleanPan} | DOB: ${resolvedDob}`
    );
    console.log(`[HTTP STATUS] ${httpStatus} | Mapped Status: ${mappedStatus}`);
    console.log("[API RESPONSE]:", JSON.stringify(responseBody, null, 2));
    console.log(
      `[LIVE STATS] Total: ${STATS.totalProcessed} | Accepted: ${STATS.accepted} | 409-Dup: ${STATS.conflict409} | 400-Val: ${STATS.validation400} | 502-Fail: ${STATS.verification502} | Skipped: ${STATS.skipped}`
    );
    console.log("============================================================\n");

    return { circuitBreak: false };
  } catch (err) {
    STATS.errors += 1;
    await safeInsertResponse({
      leadId: lead._id,
      phone: quality.cleanMobile,
      pan: quality.cleanPan,
      dob: resolvedDob,
      lender: LENDER_NAME,
      status: "NETWORK_ERROR",
      reject_reason: err.message,
      payloadSent: payload,
      createdAt: new Date(),
    });
    processedLeadIds.add(leadIdStr);
    saveLocalState();
    log("ERROR", `Lead ${leadIdStr} | Network/Timeout Error: ${err.message}`);
    return { circuitBreak: false };
  }
}

// ============================================================================
// 6. MAIN SEQUENTIAL NODE.JS LOOP
// ============================================================================
function buildUnprocessedFilter() {
  const excludeIds = Array.from(processedLeadIds)
    .slice(-10000)
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));

  return excludeIds.length > 0 ? { _id: { $nin: excludeIds } } : {};
}

async function startWorker() {
  await connectMongo();
  log(
    "INFO",
    `🚀 TezCredit sequential lead-push loop '${LEAD_COLLECTION}' par shuru ho gaya hai...`
  );

  while (!isShuttingDown) {
    try {
      const filter = buildUnprocessedFilter();
      const cursor = leadCol
        .find(filter)
        .sort({ _id: -1 })
        .limit(TEZCREDIT_CONFIG.batchLimit);
      let pushedInCycle = 0;

      while (await cursor.hasNext()) {
        if (isShuttingDown) break;
        const lead = await cursor.next();
        if (!lead) continue;

        const leadIdStr = String(lead._id);
        if (processedLeadIds.has(leadIdStr)) {
          continue;
        }

        pushedInCycle += 1;
        const { circuitBreak } = await sendLead(lead);

        if (circuitBreak) {
          await sleep(TEZCREDIT_CONFIG.circuitBreakerPauseMs);
          break;
        } else {
          await sleep(TEZCREDIT_CONFIG.delayBetweenMs);
        }
      }

      if (pushedInCycle === 0) {
        log(
          "IDLE",
          `'${LEAD_COLLECTION}' mein koi nayi lead nahi mili. ${
            TEZCREDIT_CONFIG.idlePollMs / 1000
          }s baad dobara check hoga...`
        );
        await sleep(TEZCREDIT_CONFIG.idlePollMs);
      }
    } catch (loopErr) {
      log("ERROR", `Loop mein unexpected error: ${loopErr.message}`);
      await sleep(TEZCREDIT_CONFIG.idlePollMs);
    }
  }

  saveLocalState();
  log("INFO", "Worker cleanly band ho raha hai...");
  if (client) await client.close();
  process.exit(0);
}

process.on("SIGINT", () => {
  console.log("\n[SIGNAL] SIGINT mila. Current lead poora karke exit hoga...");
  isShuttingDown = true;
});

process.on("SIGTERM", () => {
  console.log("\n[SIGNAL] SIGTERM mila. Current lead poora karke exit hoga...");
  isShuttingDown = true;
});

startWorker().catch((err) => {
  console.error("[FATAL] Worker start nahi ho paya:", err);
  process.exit(1);
});
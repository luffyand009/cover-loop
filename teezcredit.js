const { MongoClient, ObjectId } = require("mongodb");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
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

const PINCODE_FILE_CANDIDATES = [
  process.env.TEZCREDIT_PINCODE_FILE,
  path.join(__dirname, "xlsx", "tezcredit.xlsx"),
  path.join(__dirname, "tezcredit.xlsx"),
].filter(Boolean);
const PINCODE_SHEET_NAME = process.env.TEZCREDIT_PINCODE_SHEET || "";
const PINCODE_COLUMN_NAME = process.env.TEZCREDIT_PINCODE_COLUMN || "pincode";

const MIN_AGE = Number(process.env.TEZCREDIT_MIN_AGE || 21);
const MAX_AGE = Number(process.env.TEZCREDIT_MAX_AGE || 58);
const MIN_INCOME = Number(process.env.TEZCREDIT_MIN_INCOME || 20000);
const STRICT_SALARIED_ONLY = true;
const DAILY_LIMIT = Number(
  process.argv[2] || process.env.TEZCREDIT_DAILY_LIMIT || 0
); // 0 = unlimited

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
let allowedPincodes = new Set();

const processedLeadIds = new Set();
const pushedMobiles = new Set();
const pushedPans = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(level, message) {
  const timestamp = new Date().toISOString();
  console.log(`${timestamp} - ${level} - ${message}`);
}

// ============================================================================
// 2. EXCEL / CSV SE PINCODES LOAD KARNE KA FUNCTION
// ============================================================================
function loadValidPincodes() {
  const pincodes = new Set();
  const targetColLower = PINCODE_COLUMN_NAME.trim().toLowerCase();

  for (const filePath of PINCODE_FILE_CANDIDATES) {
    try {
      if (!fs.existsSync(filePath)) continue;

      const workbook = XLSX.readFile(filePath);
      const sheetName = PINCODE_SHEET_NAME || workbook.SheetNames[0];
      const worksheet = workbook.Sheets[sheetName];
      if (!worksheet) continue;

      const rows = XLSX.utils.sheet_to_json(worksheet, { defval: "" });
      for (const row of rows) {
        let rawVal = "";
        for (const [key, val] of Object.entries(row)) {
          const k = String(key).trim().toLowerCase();
          if (
            k === targetColLower ||
            k === "pincode" ||
            k === "pin_code" ||
            k === "pin"
          ) {
            rawVal = val;
            break;
          }
        }
        if (rawVal === "" || rawVal === null || rawVal === undefined) {
          rawVal = Object.values(row)[0];
        }

        const cleaned = String(rawVal || "")
          .replace(/\D/g, "")
          .trim()
          .slice(0, 6);
        if (/^\d{6}$/.test(cleaned)) {
          pincodes.add(cleaned);
        }
      }

      if (pincodes.size > 0) {
        log(
          "INFO",
          `📍 Excel se ${pincodes.size} valid pincodes load hue (${filePath})`
        );
        return pincodes;
      }
    } catch (err) {
      log(
        "WARN",
        `Pincode file (${filePath}) padhne mein dikkat aayi: ${err.message}`
      );
    }
  }

  log(
    "WARN",
    `📍 Koi pincode Excel file nahi mili ya list khali hai — sab pincodes allow rahenge.`
  );
  return pincodes;
}

// ============================================================================
// 3. LOCAL CHECKPOINT STATE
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
// 4. MONGODB CONNECTION & LEAD MARKING
// ============================================================================
async function connectMongo() {
  allowedPincodes = loadValidPincodes();
  loadLocalState();
  client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  leadCol = db.collection(LEAD_COLLECTION);
  responseCol = db.collection(RESPONSE_COLLECTION);

  log(
    "INFO",
    `✅ MongoDB Connected | DB: ${DB_NAME} | Source: ${LEAD_COLLECTION} | Response: ${RESPONSE_COLLECTION} | SalariedOnly: ${STRICT_SALARIED_ONLY} | Age: ${MIN_AGE}-${MAX_AGE} | MinIncome: ₹${MIN_INCOME} | Pincodes: ${allowedPincodes.size} | DailyLimit: ${DAILY_LIMIT || "Unlimited"} | Cached: ${processedLeadIds.size}`
  );
}

async function markLeadProcessedInDb(leadId, statusTag) {
  try {
    await leadCol.updateOne(
      { _id: leadId },
      {
        $set: {
          [`lenders.${LENDER_NAME}.processed`]: true,
          [`lenders.${LENDER_NAME}.status`]: statusTag,
          [`lenders.${LENDER_NAME}.processedAt`]: new Date(),
        },
        $addToSet: {
          processed: `${LENDER_NAME}:${statusTag}`,
        },
      }
    );
  } catch (err) {
    log("WARN", `Lead ${leadId} ka DB status update nahi ho paya: ${err.message}`);
  }
}

// ============================================================================
// 5. DOB, AGE, EMPLOYMENT & DATA VALIDATION HELPERS
// ============================================================================
function parseDobToDate(dobRaw) {
  if (dobRaw === null || dobRaw === undefined || String(dobRaw).trim() === "") {
    return null;
  }

  if (dobRaw instanceof Date && !Number.isNaN(dobRaw.getTime())) {
    return dobRaw;
  }

  let str = String(dobRaw).trim();
  if (str.includes("T")) str = str.split("T")[0];

  const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const [, day, month, year] = dmyMatch;
    const dt = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymdMatch) {
    const [, year, month, day] = ymdMatch;
    const dt = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  const temp = new Date(str);
  return Number.isNaN(temp.getTime()) ? null : temp;
}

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

function formatIsoDob(dt) {
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function resolveSalaryDate(rawSalaryDate) {
  if (rawSalaryDate && /^\d{4}-\d{2}-\d{2}$/.test(String(rawSalaryDate).trim())) {
    return String(rawSalaryDate).trim();
  }
  const now = new Date();
  const lastDay = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)
  );
  return formatIsoDob(lastDay);
}

function resolveEmploymentType(doc) {
  const empRaw = String(
    doc.employment_type || doc.employmentType || doc.employment || ""
  )
    .trim()
    .toUpperCase();

  if (!empRaw) return "MISSING";
  if (/^(SALARIED|SALARIAT|SAL)/.test(empRaw) || empRaw.includes("SALARIED")) {
    return "Salaried";
  }
  return empRaw;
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

function extractIncome(doc) {
  const raw =
    doc.income ?? doc.monthly_income ?? doc.monthly_salary ?? doc.salary ?? 0;
  const num = Number(String(raw).replace(/[^0-9.]/g, ""));
  return Number.isFinite(num) ? num : 0;
}

function extractPincode(doc) {
  return String(doc.pincode || doc.pin_code || doc.pin || "")
    .replace(/\D/g, "")
    .trim()
    .slice(0, 6);
}

function validateLeadQuality(doc) {
  const cleanMobile = String(doc.phone || doc.phoneNumber || doc.mobile || "")
    .replace(/\D/g, "")
    .slice(-10);
  const cleanPan = String(doc.pan || doc.pancard || doc.pancard_num || "")
    .toUpperCase()
    .trim();
  const cleanPincode = extractPincode(doc);

  const employmentType = resolveEmploymentType(doc);
  const parsedDob = parseDobToDate(
    doc.dob || doc.date_of_birth || doc.dateOfBirth
  );
  const age = parsedDob ? calculateExactAge(parsedDob) : null;
  const formattedDob = parsedDob ? formatIsoDob(parsedDob) : "";
  const income = extractIncome(doc);

  if (STRICT_SALARIED_ONLY && employmentType !== "Salaried") {
    return {
      ok: false,
      reason: `NON_SALARIED_LEAD_FOUND_${employmentType}`,
      cleanMobile,
      cleanPan,
      cleanPincode,
      formattedDob,
      employmentType,
    };
  }

  if (allowedPincodes.size > 0) {
    if (!/^\d{6}$/.test(cleanPincode) || !allowedPincodes.has(cleanPincode)) {
      return {
        ok: false,
        reason: `UNSERVICEABLE_PINCODE_${cleanPincode || "MISSING"}`,
        cleanMobile,
        cleanPan,
        cleanPincode,
        formattedDob,
        employmentType,
      };
    }
  }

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
      cleanPincode,
      formattedDob,
      employmentType,
    };
  }

  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan) || cleanPan === "ABCDE1234F") {
    return {
      ok: false,
      reason: "INVALID_OR_DUMMY_PAN",
      cleanMobile,
      cleanPan,
      cleanPincode,
      formattedDob,
      employmentType,
    };
  }

  if (age === null || age < MIN_AGE || age > MAX_AGE) {
    return {
      ok: false,
      reason: `AGE_OUT_OF_RANGE_${MIN_AGE}_${MAX_AGE}_AGE_${age ?? "NA"}`,
      cleanMobile,
      cleanPan,
      cleanPincode,
      formattedDob,
      employmentType,
    };
  }

  if (income < MIN_INCOME) {
    return {
      ok: false,
      reason: `INCOME_BELOW_${MIN_INCOME}_FOUND_${income}`,
      cleanMobile,
      cleanPan,
      cleanPincode,
      formattedDob,
      employmentType,
    };
  }

  return {
    ok: true,
    cleanMobile,
    cleanPan,
    cleanPincode,
    formattedDob,
    employmentType,
    income,
  };
}

function buildPayload(
  doc,
  cleanMobile,
  cleanPan,
  cleanPincode,
  resolvedDob,
  income
) {
  const { first_name, last_name } = splitFullName(
    doc.name || `${doc.first_name || ""} ${doc.last_name || ""}`
  );
  const validPin = /^\d{6}$/.test(cleanPincode) ? cleanPincode : "122001";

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

  const monthlySalary = income >= MIN_INCOME ? income : MIN_INCOME;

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
    salary_date: resolveSalaryDate(doc.salary_date),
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
// 6. SINGLE LEAD PROCESSOR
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
  const quality = validateLeadQuality(lead);

  // Step 1: Salaried, Pincode, Quality, Age (21-58) & Income (>= 20000) check
  if (!quality.ok) {
    await safeInsertResponse({
      leadId: lead._id,
      phone: quality.cleanMobile,
      pan: quality.cleanPan,
      pincode: quality.cleanPincode,
      dob: quality.formattedDob,
      employment_type: quality.employmentType,
      lender: LENDER_NAME,
      status: "LOCAL_FILTER_REJECTED",
      reject_reason: quality.reason,
      createdAt: new Date(),
    });
    await markLeadProcessedInDb(lead._id, "local_filter_rejected");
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
      pincode: quality.cleanPincode,
      dob: quality.formattedDob,
      employment_type: quality.employmentType,
      lender: LENDER_NAME,
      status: "DUPLICATE_SKIPPED",
      reject_reason: "LOCAL_CHECKPOINT_DEDUPE",
      createdAt: new Date(),
    });
    await markLeadProcessedInDb(lead._id, "duplicate_skipped");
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
    quality.cleanPincode,
    quality.formattedDob,
    quality.income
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

    if (httpStatus === 401 || httpStatus === 403) {
      console.error(
        `\n[CIRCUIT BREAKER] HTTP ${httpStatus} aaya:`,
        JSON.stringify(responseBody)
      );
      console.error(
        "[CIRCUIT BREAKER] Worker 5 minute ke liye pause ho raha hai...\n"
      );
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

    await safeInsertResponse({
      leadId: lead._id,
      phone: quality.cleanMobile,
      pan: quality.cleanPan,
      pincode: quality.cleanPincode,
      dob: quality.formattedDob,
      employment_type: quality.employmentType,
      lender: LENDER_NAME,
      status: mappedStatus,
      http_status: httpStatus,
      reject_reason: rejectReason,
      payloadSent: payload,
      apiResponse: responseBody,
      createdAt: new Date(),
    });

    await markLeadProcessedInDb(lead._id, mappedStatus.toLowerCase());
    processedLeadIds.add(leadIdStr);
    if (mappedStatus === "ACCEPTED" || httpStatus === 409) {
      pushedMobiles.add(quality.cleanMobile);
      pushedPans.add(quality.cleanPan);
    }
    saveLocalState();

    STATS.totalProcessed += 1;
    if (mappedStatus === "ACCEPTED") STATS.accepted += 1;
    else if (httpStatus === 409) STATS.conflict409 += 1;
    else if (httpStatus === 400) STATS.validation400 += 1;
    else if (httpStatus === 502) STATS.verification502 += 1;
    else STATS.errors += 1;

    console.log("\n============================================================");
    console.log(
      `[LEAD PUSHED] ID: ${leadIdStr} | Name: ${payload.first_name} ${payload.last_name} | Phone: ${quality.cleanMobile} | PAN: ${quality.cleanPan} | Pin: ${quality.cleanPincode} | DOB: ${quality.formattedDob} | Income: ₹${quality.income} | Emp: Salaried`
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
      pincode: quality.cleanPincode,
      dob: quality.formattedDob,
      employment_type: quality.employmentType,
      lender: LENDER_NAME,
      status: "NETWORK_ERROR",
      reject_reason: err.message,
      payloadSent: payload,
      createdAt: new Date(),
    });
    await markLeadProcessedInDb(lead._id, "network_error");
    processedLeadIds.add(leadIdStr);
    saveLocalState();
    log("ERROR", `Lead ${leadIdStr} | Network/Timeout Error: ${err.message}`);
    return { circuitBreak: false };
  }
}

// ============================================================================
// 7. MAIN SEQUENTIAL NODE.JS LOOP
// ============================================================================
function buildUnprocessedFilter() {
  const conditions = [
    { [`lenders.${LENDER_NAME}.processed`]: { $ne: true } },
    {
      $or: [
        { processed: { $exists: false } },
        { processed: { $not: { $regex: new RegExp(`^${LENDER_NAME}:`, "i") } } },
      ],
    },
  ];

  const excludeIds = Array.from(processedLeadIds)
    .slice(-10000)
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));

  if (excludeIds.length > 0) {
    conditions.push({ _id: { $nin: excludeIds } });
  }

  if (STRICT_SALARIED_ONLY) {
    conditions.push({
      $or: [
        { employment_type: /^salar/i },
        { employmentType: /^salar/i },
        { employment: /^salar/i },
      ],
    });
  }

  if (allowedPincodes.size > 0) {
    const pinArray = Array.from(allowedPincodes);
    const pinNumericArray = pinArray.map(Number).filter((n) => !Number.isNaN(n));
    const allPins = [...pinArray, ...pinNumericArray];

    conditions.push({
      $or: [
        { pincode: { $in: allPins } },
        { pin_code: { $in: allPins } },
        { pin: { $in: allPins } },
      ],
    });
  }

  return { $and: conditions };
}

async function startWorker() {
  await connectMongo();
  log(
    "INFO",
    `🚀 TezCredit sequential lead-push loop '${LEAD_COLLECTION}' par shuru ho gaya hai...`
  );

  while (!isShuttingDown) {
    if (DAILY_LIMIT > 0 && STATS.totalProcessed >= DAILY_LIMIT) {
      log(
        "INFO",
        `🎯 Daily limit (${DAILY_LIMIT}) poori ho gayi hai. Loop rok rahe hain.`
      );
      break;
    }

    try {
      const remaining =
        DAILY_LIMIT > 0
          ? Math.max(1, DAILY_LIMIT - STATS.totalProcessed)
          : TEZCREDIT_CONFIG.batchLimit;
      const limit = Math.min(TEZCREDIT_CONFIG.batchLimit, remaining);

      const filter = buildUnprocessedFilter();
      const cursor = leadCol.find(filter).sort({ _id: -1 }).limit(limit);
      let pushedInCycle = 0;

      while (await cursor.hasNext()) {
        if (isShuttingDown) break;
        if (DAILY_LIMIT > 0 && STATS.totalProcessed >= DAILY_LIMIT) break;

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

      if (DAILY_LIMIT > 0 && STATS.totalProcessed >= DAILY_LIMIT) {
        break;
      }

      if (pushedInCycle === 0) {
        log(
          "IDLE",
          `'${LEAD_COLLECTION}' mein koi nayi matching salaried lead nahi mili. ${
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
  log("INFO", `Worker cleanly band ho raha hai... Stats: ${JSON.stringify(STATS)}`);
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
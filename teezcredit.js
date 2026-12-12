const { MongoClient } = require("mongodb");
const axios = require("axios");
const path = require("path");
const XLSX = require("xlsx");
require("dotenv").config();

const MONGO_URI =
  process.env.MONGO_URI_COVER ||
  process.env.MONGO_URL ||
  "mongodb+srv://asijavishal3_db_user:aiKkgpYgNvu9egpY@cluster0.c7hi3x6.mongodb.net/cover?retryWrites=true&w=majority";

const DB_NAME = process.env.DB_NAME || "coverloop";
const LEAD_COLLECTION = process.env.LEAD_COLLECTION || "keshvadb";
const RESPONSE_COLLECTION =
  process.env.TEZCREDIT_RESPONSE_COLLECTION || "tezcreditLeadResponses";
const LENDER_NAME = "tezcredit";

const TEZCREDIT_CONFIG = {
  url:
    process.env.TEZCREDIT_URL ||
    "https://partner-api.tezcredit.com/partner/lead-push",
  partnerId: process.env.TEZCREDIT_PARTNER_ID || "538e2a8096",
  apiKey:
    process.env.TEZCREDIT_API_KEY ||
    "pk_live_538e2a8096_c7a9e2f4b1d8c6a3f5e7b8j4c4a6f8e1c1h7",
};

const PINCODE_FILE_PATH = path.join(__dirname, "xlsx", "tezcredit.xlsx");

const MIN_AGE = Number(process.env.TEZCREDIT_MIN_AGE || 21);
const MAX_AGE = Number(process.env.TEZCREDIT_MAX_AGE || 58);
const MIN_INCOME = Number(process.env.TEZCREDIT_MIN_INCOME || 20000);

const BATCH_SIZE = Number(process.env.TEZCREDIT_BATCH_SIZE || 500);
const REQUEST_TIMEOUT = Number(process.env.TEZCREDIT_TIMEOUT_MS || 30000);
const LEAD_DELAY = Number(process.env.TEZCREDIT_LEAD_DELAY_MS || 600);
const BATCH_DELAY = Number(process.env.TEZCREDIT_BATCH_DELAY_MS || 2000);

function log(level, message) {
  console.log(`${new Date().toISOString()} [${level}] ${message}`);
}

function loadValidPincodes() {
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

  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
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

function extractIncome(lead) {
  const raw =
    lead.income ??
    lead.monthly_income ??
    lead.monthly_salary ??
    lead.salary ??
    0;
  const num = Number(String(raw).replace(/[^0-9.]/g, ""));
  return Number.isFinite(num) ? num : 0;
}

function isSalaried(lead) {
  const emp = String(
    lead.employment_type || lead.employmentType || lead.employment || ""
  )
    .trim()
    .toUpperCase();
  return /^(SALARIED|SALARIAT|SAL)/.test(emp) || emp.includes("SALARIED");
}

function splitFullName(fullName) {
  const clean = String(fullName || "").trim();
  if (!clean || clean.toUpperCase() === "NA") {
    return { first_name: "Customer", last_name: "User" };
  }
  const parts = clean.split(/\s+/);
  return {
    first_name: parts[0] || "Customer",
    last_name: parts.slice(1).join(" ") || "User",
  };
}

// API hit hone se pehle validation check
function shouldSkip(lead) {
  const cleanMobile = String(
    lead.phone || lead.phoneNumber || lead.mobile || ""
  )
    .replace(/\D/g, "")
    .slice(-10);
  const cleanPan = String(lead.pan || lead.pancard || lead.pancard_num || "")
    .toUpperCase()
    .trim();

  if (
    !/^[6-9]\d{9}$/.test(cleanMobile) ||
    /^(\d)\1{9}$/.test(cleanMobile) ||
    cleanMobile === "9876543210"
  ) {
    return "INVALID_MOBILE";
  }

  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan) || cleanPan === "ABCDE1234F") {
    return "INVALID_PAN";
  }

  if (!isSalaried(lead)) {
    return "NOT_SALARIED";
  }

  const leadPincode = String(lead.pincode || "").trim();
  if (allowedPincodes.size > 0 && !allowedPincodes.has(leadPincode)) {
    return "EXCLUDED_PINCODE";
  }

  const parsedDob = parseDobToDate(
    lead.dob || lead.date_of_birth || lead.dateOfBirth
  );
  const age = parsedDob ? calculateExactAge(parsedDob) : null;
  if (age === null || age < MIN_AGE || age > MAX_AGE) {
    return "INVALID_AGE";
  }

  const income = extractIncome(lead);
  if (income < MIN_INCOME) {
    return "LOW_INCOME";
  }

  return false;
}

function buildPayload(lead) {
  const cleanMobile = String(
    lead.phone || lead.phoneNumber || lead.mobile || ""
  )
    .replace(/\D/g, "")
    .slice(-10);
  const cleanPan = String(lead.pan || lead.pancard || lead.pancard_num || "")
    .toUpperCase()
    .trim();
  const leadPincode = String(lead.pincode || "").trim();

  const { first_name, last_name } = splitFullName(
    lead.name || `${lead.first_name || ""} ${lead.last_name || ""}`
  );
  const parsedDob = parseDobToDate(
    lead.dob || lead.date_of_birth || lead.dateOfBirth
  );
  const dob = parsedDob ? formatIsoDob(parsedDob) : "1995-01-01";
  const income = extractIncome(lead);

  const rawEmail = String(lead.email || "").trim();
  const email =
    rawEmail && rawEmail.includes("@") && rawEmail.toUpperCase() !== "NA"
      ? rawEmail
      : `${cleanMobile}@covermantra.in`;

  const rawCity = String(lead.city || "").trim();
  const city = rawCity && rawCity.toUpperCase() !== "NA" ? rawCity : "Gurgaon";

  const rawAddress = String(
    lead.address || lead.addresss || lead.employer_address || ""
  ).trim();
  const address =
    rawAddress && rawAddress.toUpperCase() !== "NA" ? rawAddress : city;

  const now = new Date();
  const defaultSalaryDate = formatIsoDob(
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
  );

  return {
    mobile: cleanMobile,
    first_name,
    last_name,
    date_of_birth: dob,
    gender: ["Male", "Female", "Other"].includes(lead.gender)
      ? lead.gender
      : "Male",
    pancard_num: cleanPan,
    employer_name:
      lead.company || lead.employer_name
        ? String(lead.company || lead.employer_name).trim()
        : "Private Limited",
    designation: "Executive",
    employer_address: address,
    email,
    city,
    state:
      lead.state && String(lead.state).toUpperCase() !== "NA"
        ? String(lead.state).trim()
        : "Haryana",
    pin_code: leadPincode || "122001",
    salary_date:
      lead.salary_date && /^\d{4}-\d{2}-\d{2}$/.test(String(lead.salary_date).trim())
        ? String(lead.salary_date).trim()
        : defaultSalaryDate,
    monthly_salary: income,
    employment_type: "Salaried",
    received_salary: "Bank Transfer",
    loan_purpose: "Personal expenses",
    source: "Covermantra",
    campaign: "Partner Integration",
    campaign_source: "API",
  };
}

async function processLead(item, leadCol, responseCol) {
  const skipReason = shouldSkip(item);
  if (skipReason) {
    log(
      "WARN",
      `Skipped lead ${item.phone || "UNKNOWN"} due to: ${skipReason}`
    );

    if (item._id) {
      await leadCol.updateOne(
        { _id: item._id },
        { $addToSet: { processed: `${LENDER_NAME}: skipped_${skipReason}` } }
      );
    }
    return false;
  }

  const payload = buildPayload(item);

  try {
    const res = await axios.post(TEZCREDIT_CONFIG.url, payload, {
      headers: {
        accept: "*/*",
        "Content-Type": "application/json",
        "partner-id": TEZCREDIT_CONFIG.partnerId,
        "api-key": TEZCREDIT_CONFIG.apiKey,
      },
      timeout: REQUEST_TIMEOUT,
      validateStatus: () => true,
    });

    const httpStatus = res.status;
    const apiResponse = res.data || {};
    const statusTag =
      httpStatus === 200 && apiResponse?.data?.status === "ACCEPTED"
        ? "ACCEPTED"
        : httpStatus === 409
        ? "DUPLICATE"
        : `HTTP_${httpStatus}`;

    const isSuccess = statusTag === "ACCEPTED" || statusTag === "DUPLICATE";

    await responseCol.insertOne({
      phone: payload.mobile,
      name: `${payload.first_name} ${payload.last_name}`.trim(),
      pan: payload.pancard_num,
      status: isSuccess ? statusTag : "FAILED",
      http_status: httpStatus,
      api_response: apiResponse,
      createdAt: new Date().toISOString().slice(0, 10),
    });

    await leadCol.updateOne(
      { _id: item._id },
      { $addToSet: { processed: `${LENDER_NAME}: ${statusTag}` } }
    );

    if (statusTag === "DUPLICATE") {
      log("WARN", `Duplicate lead recorded: ${payload.mobile}`);
    } else if (statusTag === "ACCEPTED") {
      log("INFO", `Successfully processed lead: ${payload.mobile}`);
    } else {
      log(
        "ERROR",
        `API response ${httpStatus} for lead ${payload.mobile}: ${JSON.stringify(
          apiResponse
        )}`
      );
    }

    return isSuccess;
  } catch (err) {
    if (err.response) {
      const errData = err.response.data;
      if (typeof errData === "object" && errData !== null) {
        const errorStatusTag = errData.message || "ERROR";
        await leadCol.updateOne(
          { _id: item._id },
          {
            $addToSet: {
              processed: `${LENDER_NAME}: ERROR_${errorStatusTag}`,
            },
          }
        );
        log(
          "ERROR",
          `API Error for lead ${payload.mobile}: ${JSON.stringify(errData)}`
        );
      } else {
        await leadCol.updateOne(
          { _id: item._id },
          {
            $addToSet: {
              processed: `${LENDER_NAME}: ERROR_HTML_OR_STRING`,
            },
          }
        );
        log(
          "ERROR",
          `Failed for lead ${payload.mobile} with status/HTML: ${errData}`
        );
      }
    } else {
      await leadCol.updateOne(
        { _id: item._id },
        { $addToSet: { processed: `${LENDER_NAME}: ERROR_NETWORK` } }
      );
      log("ERROR", `Failed for lead ${payload.mobile}: ${err.message}`);
    }
    return false;
  }
}

async function main() {
  if (allowedPincodes.size === 0) {
    log("ERROR", "❌ No pincodes loaded from Excel. Aborting execution.");
    return;
  }

  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    log("INFO", "✅ MongoDB Connected Successfully");

    const db = client.db(DB_NAME);
    const leadCol = db.collection(LEAD_COLLECTION);
    const responseCol = db.collection(RESPONSE_COLLECTION);

    const query = {
      $or: [
        { processed: { $exists: false } },
        { processed: { $not: { $regex: new RegExp(LENDER_NAME, "i") } } },
      ],
    };

    const cursor = leadCol.find(query);
    let total = 0;
    let processed = 0;
    let batch = [];

    for await (const lead of cursor) {
      total++;
      batch.push(lead);

      if (batch.length === BATCH_SIZE) {
        log("INFO", `🚀 Processing batch of ${batch.length} leads...`);
        for (const item of batch) {
          const success = await processLead(item, leadCol, responseCol);
          if (success) processed++;
          await new Promise((r) => setTimeout(r, LEAD_DELAY));
        }
        batch = [];
        await new Promise((r) => setTimeout(r, BATCH_DELAY));
      }
    }

    if (batch.length > 0) {
      log("INFO", `🚀 Processing final batch of ${batch.length} leads...`);
      for (const item of batch) {
        const success = await processLead(item, leadCol, responseCol);
        if (success) processed++;
        await new Promise((r) => setTimeout(r, LEAD_DELAY));
      }
    }

    log(
      "INFO",
      `----- SUMMARY -----\nTOTAL FETCHED: ${total}\nPROCESSED: ${processed}`
    );
    await client.close();
  } catch (err) {
    log("ERROR", `Fatal error: ${err.message}`);
    if (client) await client.close();
  }
}

main();
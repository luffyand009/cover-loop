const { MongoClient } = require("mongodb");
const axios = require("axios");
const http = require("http");
const https = require("https");
require("dotenv").config();

// ------------ CONFIG ------------ //
const MONGO_URI = process.env.MONGO_URI_COVER;
const DB_NAME = "coverloop";
const LEAD_COLLECTION = "py";
const RESPONSE_COLLECTION = "jeff_in";

const JEFF_USERNAME = process.env.JEFF_USERNAME || "covermantra-in";
const JEFF_PASSWORD = process.env.JEFF_PASSWORD || "7adoOCKZUfel9Tbo";
const REGISTER_URL =
  "https://api.jeff-app.com/affiliates/leads/1.1/register/in";
const REJECT_EXISTING = process.env.JEFF_REJECT_EXISTING === "true"; // default false

const MAX_LEADS = 25000;
const BATCH_SIZE = 100;
const MAX_WORKERS = 5;
const REQUEST_TIMEOUT = 35000;
const BATCH_DELAY = 10000;

const authHeader =
  "Basic " + Buffer.from(`${JEFF_USERNAME}:${JEFF_PASSWORD}`).toString("base64");

const httpAgent = new http.Agent({ family: 4 });
const httpsAgent = new https.Agent({ family: 4 });

const VALID_STATES = new Set([
  "ANDHRA_PRADESH", "ARUNACHAL_PRADESH", "ASSAM", "BIHAR", "CHHATTISGARH",
  "GOA", "GUJARAT", "HARYANA", "HIMACHAL_PRADESH", "JHARKHAND",
  "KARNATAKA", "KERALA", "MADHYA_PRADESH", "MAHARASHTRA", "MANIPUR",
  "MEGHALAYA", "MIZORAM", "NAGALAND", "ODISHA", "PUNJAB",
  "RAJASTHAN", "SIKKIM", "TAMILNADU", "TELANGANA", "TRIPURA",
  "UTTAR_PRADESH", "UTTARAKHAND", "WEST_BENGAL",
  "ANDAMAN_AND_NICOBAR_ISLANDS", "CHANDIGARH", "DADRA_AND_NAGAR_HAVELI",
  "DAMAN_AND_DIU", "DELHI", "JAMMU_AND_KASHMIR", "LADAKH",
  "LAKSHADWEEP", "PUDUCHERRY",
]);

const PIN_PREFIX_TO_STATE = {
  "11": "DELHI", "12": "HARYANA", "13": "HARYANA",
  "14": "PUNJAB", "15": "PUNJAB", "16": "CHANDIGARH",
  "17": "HIMACHAL_PRADESH", "18": "JAMMU_AND_KASHMIR", "19": "JAMMU_AND_KASHMIR",
  "20": "UTTAR_PRADESH", "21": "UTTAR_PRADESH", "22": "UTTAR_PRADESH",
  "23": "UTTAR_PRADESH", "24": "UTTAR_PRADESH", "25": "UTTAR_PRADESH",
  "26": "UTTAR_PRADESH", "27": "UTTAR_PRADESH", "28": "UTTAR_PRADESH",
  "30": "RAJASTHAN", "31": "RAJASTHAN", "32": "RAJASTHAN",
  "33": "RAJASTHAN", "34": "RAJASTHAN",
  "36": "GUJARAT", "37": "GUJARAT", "38": "GUJARAT", "39": "GUJARAT",
  "40": "MAHARASHTRA", "41": "MAHARASHTRA", "42": "MAHARASHTRA",
  "43": "MAHARASHTRA", "44": "MAHARASHTRA",
  "45": "MADHYA_PRADESH", "46": "MADHYA_PRADESH", "47": "MADHYA_PRADESH", "48": "MADHYA_PRADESH",
  "49": "CHHATTISGARH", "50": "TELANGANA",
  "51": "ANDHRA_PRADESH", "52": "ANDHRA_PRADESH", "53": "ANDHRA_PRADESH",
  "56": "KARNATAKA", "57": "KARNATAKA", "58": "KARNATAKA", "59": "KARNATAKA",
  "60": "TAMILNADU", "61": "TAMILNADU", "62": "TAMILNADU", "63": "TAMILNADU", "64": "TAMILNADU",
  "67": "KERALA", "68": "KERALA", "69": "KERALA",
  "70": "WEST_BENGAL", "71": "WEST_BENGAL", "72": "WEST_BENGAL", "73": "WEST_BENGAL", "74": "WEST_BENGAL",
  "75": "ODISHA", "76": "ODISHA", "77": "ODISHA",
  "78": "ASSAM", "79": "ARUNACHAL_PRADESH",
  "80": "BIHAR", "81": "BIHAR", "82": "BIHAR", "83": "JHARKHAND", "84": "BIHAR", "85": "BIHAR",
};

function log(level, msg) {
  console.log(`${new Date().toISOString()} - ${level} - ${msg}`);
}

function normalizePhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  if (digits.length === 10) return `+91${digits}`;
  if (digits.startsWith("91") && digits.length === 12) return `+${digits}`;
  return digits.length >= 10 ? `+91${digits.slice(-10)}` : null;
}

function normalizeDob(dob) {
  if (!dob) return null;
  if (dob instanceof Date && !isNaN(dob.getTime())) {
    return dob.toISOString().split("T")[0];
  }
  const s = String(dob).trim();
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  const parsed = new Date(s);
  return !isNaN(parsed.getTime()) ? parsed.toISOString().split("T")[0] : null;
}

function normalizePin(pin) {
  const digits = String(pin || "").replace(/\D/g, "");
  return /^\d{6}$/.test(digits) ? digits : null;
}

function normalizePan(pan) {
  const clean = String(pan || "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(clean) ? clean : null;
}

function normalizeState(stateInput, pinCode) {
  let s = String(stateInput || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z\s_]/g, "")
    .replace(/\s+/g, "_");
  if (s === "TAMIL_NADU") s = "TAMILNADU";
  if (s === "ORISSA") s = "ODISHA";
  if (VALID_STATES.has(s)) return s;
  const prefix = String(pinCode || "").slice(0, 2);
  return PIN_PREFIX_TO_STATE[prefix] || null;
}

function normalizeEmployment(emp) {
  const s = String(emp || "").trim().toUpperCase().replace(/[-\s]+/g, "_");
  if (["SALARIED", "SELF_EMPLOYED", "STUDENT", "UNEMPLOYED"].includes(s)) return s;
  return "SALARIED";
}

function getSkipReason(lead) {
  if (Array.isArray(lead.processed) && lead.processed.some((x) => String(x).toLowerCase().startsWith("jeff_in"))) {
    return "ALREADY_PROCESSED";
  }
  const email = String(lead.email || lead.personal_email || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "INVALID_EMAIL";
  if (!normalizePhone(lead.phoneNumber ?? lead.phone ?? lead.mobile)) return "INVALID_PHONE";
  if (!normalizeDob(lead.dateOfBirth ?? lead.dob)) return "INVALID_DOB";
  const pin = normalizePin(lead.pinCode ?? lead.pincode);
  if (!pin) return "INVALID_PINCODE";
  if (!normalizePan(lead.panCard ?? lead.pan)) return "INVALID_PAN";
  if (!normalizeState(lead.state, pin)) return "INVALID_STATE";
  const income = parseInt(String(lead.monthlyIncome ?? lead.income ?? "").replace(/\D/g, ""), 10);
  if (!income || income <= 0) return "INVALID_INCOME";
  return null;
}

function buildPayload(lead) {
  const fullName = String(lead.name || "").trim();
  const parts = fullName ? fullName.split(/\s+/) : ["Customer"];
  const firstName = String(lead.firstName || parts[0] || "Customer").trim();
  const lastName = String(lead.lastName || (parts.length > 1 ? parts.slice(1).join(" ") : "User")).trim();
  const pinCode = normalizePin(lead.pinCode ?? lead.pincode);
  const income = parseInt(String(lead.monthlyIncome ?? lead.income).replace(/\D/g, ""), 10);
  const loanAmount = parseInt(String(lead.loanAmount || Math.max(50000, income * 3)).replace(/\D/g, ""), 10) || 100000;

  return {
    email: String(lead.email || lead.personal_email).trim().toLowerCase(),
    phoneNumber: normalizePhone(lead.phoneNumber ?? lead.phone ?? lead.mobile),
    clickId: String(lead.clickId || `cm_${lead._id}`).trim(),
    subPublisherId: String(lead.subPublisherId || "covermantra").trim(),
    userAgent: lead.userAgent || "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    ipAddress: lead.ipAddress || "103.21.124.10",
    firstName,
    lastName,
    dateOfBirth: normalizeDob(lead.dateOfBirth ?? lead.dob),
    gender: String(lead.gender || "MALE").trim().toUpperCase() === "FEMALE" ? "FEMALE" : "MALE",
    state: normalizeState(lead.state, pinCode),
    city: String(lead.city || "").trim(),
    address: String(lead.address || "").trim(),
    pinCode,
    monthlyIncome: income,
    employmentStatus: normalizeEmployment(lead.employmentStatus ?? lead.employment),
    salaryReceiptMethod: String(lead.salaryReceiptMethod || "IN_BANK_ACCOUNT").trim().toUpperCase() === "IN_CASH" ? "IN_CASH" : "IN_BANK_ACCOUNT",
    companyName: String(lead.companyName || lead.company || "Company").trim(),
    panCard: normalizePan(lead.panCard ?? lead.pan),
    loanAmount,
  };
}

let client, leadCol, responseCol;

async function processLead(lead) {
  const skip = getSkipReason(lead);
  if (skip) {
    if (skip === "ALREADY_PROCESSED") return false;
    await leadCol.updateOne({ _id: lead._id }, { $addToSet: { processed: `jeff_in: skipped_${skip}` } });
    return false;
  }

  const payload = buildPayload(lead);
  const res = await axios.post(REGISTER_URL, payload, {
    params: { "reject-existing": String(REJECT_EXISTING) },
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: authHeader,
    },
    timeout: REQUEST_TIMEOUT,
    httpAgent,
    httpsAgent,
    validateStatus: () => true,
  });

  const body = res.data || {};
  const ok = res.status === 200 && body.status === "OK";

  await responseCol.insertOne({
    phone: payload.phoneNumber,
    pan: payload.panCard,
    httpStatus: res.status,
    status: ok ? "OK" : "ERROR",
    leadId: body.leadId || null,
    isNew: body.isNew ?? null,
    url: body.url || null,
    response: body,
    createdAt: new Date().toISOString(),
  });

  await leadCol.updateOne(
    { _id: lead._id },
    {
      $set: {
        jeff_in_status: ok ? "OK" : "ERROR",
        jeff_in_lead_id: body.leadId || null,
        jeff_in_url: body.url || null,
      },
      $addToSet: { processed: ok ? "jeff_in" : "jeff_in_FAILED" },
    }
  );

  log(ok ? "INFO" : "WARN", `${payload.phoneNumber} -> HTTP ${res.status} (${body.status || "ERR"})`);
  return ok;
}

async function runBatch(items) {
  let idx = 0;
  let okCount = 0;
  const workers = Array.from({ length: Math.min(MAX_WORKERS, items.length) }, async () => {
    while (idx < items.length) {
      const item = items[idx++];
      try {
        if (await processLead(item)) okCount++;
      } catch (e) {
        log("ERROR", e.message);
      }
    }
  });
  await Promise.all(workers);
  return okCount;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  if (!MONGO_URI) throw new Error("MONGO_URI_COVER missing in .env");
  client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  leadCol = db.collection(LEAD_COLLECTION);
  responseCol = db.collection(RESPONSE_COLLECTION);

  const cursor = leadCol
    .find({
      $or: [
        { processed: { $exists: false } },
        { processed: { $not: { $regex: /^jeff_in/i } } },
      ],
    })
    .limit(MAX_LEADS);

  let batch = [];
  let totalOk = 0;

  for await (const lead of cursor) {
    batch.push(lead);
    if (batch.length === BATCH_SIZE) {
      totalOk += await runBatch(batch);
      batch = [];
      await sleep(BATCH_DELAY);
    }
  }
  if (batch.length) {
    totalOk += await runBatch(batch);
  }

  log("INFO", `Done. Approved/OK count: ${totalOk}`);
  await client.close();
}

main().catch((err) => {
  log("ERROR", err.message);
  if (client) client.close();
});
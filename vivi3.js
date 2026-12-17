const { MongoClient } = require("mongodb");
const axios = require("axios");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI_COVER;
const DB_NAME = "coverloop";

const LEAD_COLLECTION = process.env.LEAD_COLLECTION || "keshvadb";
const RESPONSE_COLLECTION = process.env.RESPONSE_COLLECTION || "cover_vivi";

// ⚠️ Update BASE_URL for Production after confirming with Vivifi Integration Manager
const BASE_URL =
  process.env.VIVIFI_BASE_URL || "https://stageapi.finextqa.xyz:443";
const ACCESS_TOKEN_URL =
  process.env.VIVIFI_ACCESS_TOKEN_URL || `${BASE_URL}/api/AccessToken/Post`;
const DEDUPE_API_URL =
  process.env.VIVIFI_DEDUPE_API_URL ||
  `${BASE_URL}/api/LeadCustomer/PostDedupeLead`;
const SUBMIT_API_URL =
  process.env.VIVIFI_SUBMIT_API_URL ||
  `${BASE_URL}/api/LeadCustomer/PostLeadCustomerV1`;

const USERNAME = process.env.VIVIFI_USERNAME || "CoverMantra";
const PASSWORD = process.env.VIVIFI_PASSWORD || "u?41DDBD5g3y=(";
const CAMPAIGN_ID = Number(process.env.VIVIFI_CAMPAIGN_ID || 9192300);
const LENDER_NAME = process.env.VIVIFI_LENDER_NAME || "cover";

// ------------ CONTROL ------------ //

const MAX_LEADS = Number(process.env.MAX_LEADS || 10); // Test ke baad 5000000 kar sakte hain
const BATCH_SIZE = 300;
const MAX_WORKERS = 7;
const REQUEST_TIMEOUT = 30000; // ms
const BATCH_DELAY = 1000; // ms

// --- TOKEN REFRESH CONTROL STATE --- //
let cachedToken = null;
let tokenExpiryTime = null;
let tokenPromise = null;
const REFRESH_INTERVAL_MS = 110 * 60 * 1000; // Token 2 hours valid hota hai, 110 min par refresh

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
  if (!doc) return ["NA", "NA"];

  const nameStr = (doc.name || "").trim();
  const dbLastName = (doc.last_name || "").trim();

  if (dbLastName) {
    return [nameStr || "NA", dbLastName];
  }

  const parts = nameStr.split(/\s+/);
  const first = parts[0] || "NA";
  const last = parts.length > 1 ? parts.slice(1).join(" ") : "NA";

  return [first, last];
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDob(dob) {
  if (!dob) return null;

  if (dob instanceof Date && !isNaN(dob)) {
    return `${pad2(dob.getDate())}/${pad2(dob.getMonth() + 1)}/${dob.getFullYear()}`;
  }

  if (typeof dob === "string") {
    dob = dob.trim();

    if (dob.includes("T")) {
      dob = dob.split("T")[0];
    }

    const formats = [
      { regex: /^(\d{4})-(\d{2})-(\d{2})$/, order: ["y", "m", "d"] },
      { regex: /^(\d{2})-(\d{2})-(\d{4})$/, order: ["d", "m", "y"] },
      { regex: /^(\d{4})\/(\d{2})\/(\d{2})$/, order: ["y", "m", "d"] },
      { regex: /^(\d{2})\/(\d{2})\/(\d{4})$/, order: ["d", "m", "y"] },
    ];

    for (const fmt of formats) {
      const match = dob.match(fmt.regex);
      if (!match) continue;

      const parts = {};
      fmt.order.forEach((key, idx) => {
        parts[key] = match[idx + 1];
      });

      const year = +parts.y;
      const month = +parts.m;
      const day = +parts.d;

      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return `${pad2(day)}/${pad2(month)}/${year}`;
      }
    }
  }

  return null;
}

function isValidEmail(email) {
  if (!email || typeof email !== "string") return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.toUpperCase() === "NA") return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function mapGender(gender) {
  const map = { male: 0, female: 1, other: 2, others: 2 };
  return map[(gender || "").toString().trim().toLowerCase()] ?? 0;
}

function mapIncomeType(emp) {
  const val = (emp || "").toString().trim().toLowerCase();
  if (val === "self employed" || val === "self-employed" || val === "selfemployed") {
    return 2;
  }
  return 6; // Salaried
}

function shouldSkip(lead) {
  const required = ["phone", "pan", "dob", "gender", "name", "email"];
  for (const field of required) {
    if (!lead[field]) return `MISSING_${field.toUpperCase()}`;
  }

  if (!isValidEmail(lead.email)) return "INVALID_EMAIL";
  if (formatDob(lead.dob) === null) return "INVALID_DOB";

  const phoneStr = String(lead.phone).replace(/\D/g, "").slice(-10);
  if (!/^\d{10}$/.test(phoneStr)) return "INVALID_PHONE";

  const panStr = String(lead.pan).trim().toUpperCase();
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(panStr)) return "INVALID_PAN";

  if (lead.processed && Array.isArray(lead.processed)) {
    const alreadyDone = lead.processed.some(
      (entry) =>
        String(entry).toLowerCase().startsWith(`${LENDER_NAME.toLowerCase()}:`) ||
        String(entry).toLowerCase() === LENDER_NAME.toLowerCase()
    );
    if (alreadyDone) return "ALREADY_PROCESSED";
  }

  const emp = (lead.employment || "").toString().trim().toLowerCase();
  if (emp === "self employed" || emp === "self-employed" || emp === "selfemployed") {
    return "SELF_EMPLOYED";
  }
  if (emp !== "salaried") return "INVALID_EMPLOYMENT";

  const incomeVal = parseFloat(lead.income || 0);
  if (isNaN(incomeVal) || incomeVal < 25000) return "LOW_INCOME";

  const state = (lead.state || "").toString().trim().toLowerCase();
  const isJK =
    state.includes("jammu") ||
    state.includes("kashmir") ||
    state === "j&k" ||
    state === "j and k";

  const northEastStates = [
    "arunachal pradesh",
    "assam",
    "manipur",
    "meghalaya",
    "mizoram",
    "nagaland",
    "tripura",
    "sikkim",
  ];
  if (isJK || northEastStates.includes(state)) return "EXCLUDED_STATE";

  return false;
}

// ---------------- TOKEN MANAGEMENT ---------------- //

async function getAccessToken(forceRefresh = false) {
  const now = Date.now();

  if (!forceRefresh && cachedToken && tokenExpiryTime && now < tokenExpiryTime) {
    return cachedToken;
  }

  if (tokenPromise) {
    return tokenPromise;
  }

  tokenPromise = (async () => {
    try {
      log(
        "INFO",
        forceRefresh
          ? "🔄 401 received. Fetching fresh Access Token..."
          : cachedToken
            ? "🔄 Refreshing Access Token..."
            : "🔑 Fetching Initial Access Token..."
      );

      const res = await axios.post(
        ACCESS_TOKEN_URL,
        { UserName: USERNAME, Password: PASSWORD },
        {
          headers: { "Content-Type": "application/json" },
          timeout: REQUEST_TIMEOUT,
        }
      );

      const token = res.data?.Message;
      if (!token) {
        throw new Error(`AccessToken missing in response: ${JSON.stringify(res.data)}`);
      }

      cachedToken = token;
      tokenExpiryTime = Date.now() + REFRESH_INTERVAL_MS;
      log("INFO", "✅ Access Token cached successfully.");
      return cachedToken;
    } finally {
      tokenPromise = null;
    }
  })();

  return tokenPromise;
}

// ---------------- PAYLOAD ---------------- //

function buildPayload(doc, leadReferenceId = "") {
  const [first, last] = splitName(doc);
  const dobFormatted = formatDob(doc.dob);
  const phoneClean = String(doc.phone).replace(/\D/g, "").slice(-10);
  const panClean = String(doc.pan).trim().toUpperCase();

  const personalDetails = {
    FirstName: first,
    LastName: last,
    Email: doc.email.trim(),
    PhoneNumber: phoneClean,
    DateOfBirth: dobFormatted,
    Gender: mapGender(doc.gender),
    PanNumber: panClean,
  };

  if (leadReferenceId) {
    personalDetails.LeadReferenceID = leadReferenceId;
  }

  const addressDetails = {
    ResidenceType: 1,
  };
  if (doc.pincode && /^\d{6}$/.test(String(doc.pincode).trim())) {
    addressDetails.PinCode = String(doc.pincode).trim();
  }

  return {
    Campaign: {
      CampaignId: CAMPAIGN_ID,
      IsMobile: false,
    },
    PersonalDetails: personalDetails,
    CustomerAddressDetails: addressDetails,
    CustomerIncomeDetails: {
      IncomeType: mapIncomeType(doc.employment),
      GrossIncome: parseFloat(doc.income || 0),
    },
    CustomerBankDetails: {
      AccountType: 10,
    },
  };
}

function normalizeErrorPayload(axiosError) {
  if (axiosError.response) {
    let data = axiosError.response.data;
    if (axiosError.response.status === 401 && typeof data?.Message === "string") {
      try {
        data = JSON.parse(data.Message);
      } catch (_) {}
    }
    return {
      status: axiosError.response.status,
      cfRay: axiosError.response.headers?.["cf-ray"] || null,
      data,
    };
  }
  if (axiosError.request) {
    return {
      status: 0,
      cfRay: null,
      data: { error: "No response received from Vivifi API (Timeout/Network)" },
    };
  }
  return {
    status: 0,
    cfRay: null,
    data: { error: axiosError.message },
  };
}

function parseSubmitArrayResponse(submitData) {
  let accepted = false;
  let declined = false;
  let redirectionUrl = null;
  let message = null;

  if (Array.isArray(submitData)) {
    for (const item of submitData) {
      if (item?.Type === "Message") {
        message = item.Message || null;
        if (
          item.ReasonCode === 0 ||
          String(item.Message || "").toLowerCase().includes("accepted")
        ) {
          accepted = true;
        }
        if (
          item.ReasonCode === 20 ||
          String(item.Message || "").toLowerCase().includes("declined")
        ) {
          declined = true;
        }
      }
      if (item?.Type === "RedirectionUrl" && item.Message) {
        redirectionUrl = item.Message;
      }
    }
  }

  return { accepted, declined, redirectionUrl, message };
}

// ---------------- API CALL WITH 401 RETRY & DETAILED ERROR LOG ---------------- //

async function postVivifi(url, payload, leadName, stepName, attempt = 1) {
  const token = await getAccessToken();
  const headers = {
    "Content-Type": "application/json",
    AccessToken: token,
  };

  try {
    const res = await axios.post(url, payload, {
      headers,
      timeout: REQUEST_TIMEOUT,
    });
    return {
      ok: true,
      status: res.status,
      cfRay: res.headers?.["cf-ray"] || null,
      data: res.data,
    };
  } catch (axiosError) {
    if (axiosError.response?.status === 401 && attempt === 1) {
      log("WARN", `401 on ${stepName} for ${leadName}. Refreshing token & retrying...`);
      cachedToken = null;
      await getAccessToken(true);
      return postVivifi(url, payload, leadName, stepName, 2);
    }

    const err = normalizeErrorPayload(axiosError);
    const bodyPreview =
      typeof err.data === "string"
        ? err.data.slice(0, 300)
        : JSON.stringify(err.data);

    log(
      "WARN",
      `HTTP ${err.status} on ${stepName} (${url}) for ${leadName} [cf-ray: ${err.cfRay || "N/A"}]: ${bodyPreview}`
    );

    return {
      ok: false,
      status: err.status,
      cfRay: err.cfRay,
      data: err.data,
    };
  }
}

// ---------------- WORKER (2-STEP: DEDUPE -> SUBMIT) ---------------- //

async function sendLead(lead) {
  log("INFO", `Processing lead: ${lead.name}`);

  // Step 1: PostDedupeLead
  const dedupePayload = buildPayload(lead);
  const dedupeRes = await postVivifi(
    DEDUPE_API_URL,
    dedupePayload,
    lead.name,
    "PostDedupeLead"
  );

  const decisionCode = dedupeRes.data?.DecisionCode;
  const leadReferenceId = dedupeRes.data?.LeadReferenceID || "";

  let submitRes = null;
  let finalStatus = "REJECTED";
  let redirectionUrl = null;
  let submitMessage = null;

  // Step 2: PostLeadCustomerV1 sirf jab dedupe pass ho (DecisionCode 10 ya 30) aur LeadReferenceID mile
  const canSubmit =
    dedupeRes.ok &&
    (decisionCode === 10 || decisionCode === 30) &&
    Boolean(leadReferenceId);

  if (canSubmit) {
    const submitPayload = buildPayload(lead, leadReferenceId);
    submitRes = await postVivifi(
      SUBMIT_API_URL,
      submitPayload,
      lead.name,
      "PostLeadCustomerV1"
    );

    const parsed = parseSubmitArrayResponse(submitRes.data);
    redirectionUrl = parsed.redirectionUrl;
    submitMessage = parsed.message;

    if (submitRes.status === 201 && parsed.accepted) {
      finalStatus = "ACCEPTED";
    } else if (parsed.declined) {
      finalStatus = "DECLINED";
    } else {
      finalStatus = "REJECTED";
    }
  } else {
    finalStatus = "REJECTED";
  }

  const nowIso = new Date().toISOString();

  try {
    await responseCol.insertOne({
      lender: LENDER_NAME,
      phone: lead.phone,
      pan: lead.pan,
      email: lead.email,
      name: lead.name,
      status: finalStatus,
      decision_code: decisionCode ?? null,
      lead_reference_id: leadReferenceId || null,
      submit_message: submitMessage,
      redirection_url: redirectionUrl,
      dedupe_response: dedupeRes.data,
      submit_response: submitRes ? submitRes.data : null,
      createdAt: nowIso.slice(0, 10),
    });
  } catch (dbError) {
    log("ERROR", `Failed to insert log in responseCol: ${dbError.message}`);
  }

  try {
    await leadCol.updateOne(
      { _id: lead._id },
      {
        $addToSet: {
          processed: `${LENDER_NAME}: ${finalStatus.toLowerCase()}`,
        },
        $set: {
          [`refer.${LENDER_NAME}`]: {
            status: finalStatus,
            decisionCode: decisionCode ?? null,
            leadReferenceId: leadReferenceId || null,
            submitMessage,
            redirectionUrl,
            dedupe: {
              ok: dedupeRes.ok,
              httpStatus: dedupeRes.status,
              cfRay: dedupeRes.cfRay,
              response: dedupeRes.data,
            },
            submit: submitRes
              ? {
                  ok: submitRes.ok,
                  httpStatus: submitRes.status,
                  cfRay: submitRes.cfRay,
                  response: submitRes.data,
                }
              : null,
            updatedAt: nowIso,
          },
        },
      }
    );
  } catch (dbError) {
    log("ERROR", `Failed to update refer.${LENDER_NAME} in leadCol: ${dbError.message}`);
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

      const item = items[currentIndex];
      try {
        await fn(item);
        successCount++;
      } catch (e) {
        log("ERROR", `FAILED → ${e.message}`);
      }
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return successCount;
}

async function processBatch(batch) {
  return runWithConcurrencyLimit(batch, MAX_WORKERS, (lead) => sendLead(lead));
}

// ---------------- MAIN PROCESS ---------------- //

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processLeads() {
  log("INFO", `🔍 Fetching unprocessed leads from ${LEAD_COLLECTION}...`);

  const query = {
    $or: [
      { processed: { $exists: false } },
      {
        processed: {
          $not: { $regex: `^${LENDER_NAME}`, $options: "i" },
        },
      },
    ],
  };

  const cursor = leadCol.find(query).limit(MAX_LEADS);

  let total = 0;
  let processed = 0;
  let skipped = 0;
  const skipCounts = {};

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
      skipCounts[skipReason] = (skipCounts[skipReason] || 0) + 1;

      const skipTag = `${LENDER_NAME}: skipped_${skipReason}`;

      skippedBulkOps.push({
        updateOne: {
          filter: { _id: lead._id },
          update: {
            $addToSet: { processed: skipTag },
            $set: {
              [`refer.${LENDER_NAME}`]: {
                status: "SKIPPED",
                reason: skipReason,
                updatedAt: new Date().toISOString(),
              },
            },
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
      log("INFO", `🚀 Processing batch of ${batch.length} leads...`);
      processed += await processBatch(batch);
      batch = [];
      await sleep(BATCH_DELAY);
    }
  }

  if (batch.length) {
    log("INFO", `🚀 Processing final batch of ${batch.length} leads...`);
    processed += await processBatch(batch);
  }

  if (skippedBulkOps.length > 0) {
    await leadCol.bulkWrite(skippedBulkOps);
    skippedBulkOps = [];
  }

  log("INFO", "----- SUMMARY -----");
  log("INFO", `TOTAL UNPROCESSED FETCHED : ${total}`);
  log("INFO", `PROCESSED (API ATTEMPTS)  : ${processed}`);
  log("INFO", `TOTAL SKIPPED (UPDATED DB): ${skipped}`);
  if (skipped > 0) {
    log("INFO", `SKIP BREAKDOWN            : ${JSON.stringify(skipCounts)}`);
  }
}

// ---------------- RUN ---------------- //

async function main() {
  try {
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
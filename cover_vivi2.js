const { MongoClient } = require("mongodb");
const axios = require("axios");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI_COVER;
const DB_NAME = "coverloop";

const LEAD_COLLECTION = "keshvadb";
const RESPONSE_COLLECTION = "cover_vivi";

const BASE_URL = (process.env.VIVIFI_BASE_URL || "https://stageapi.finextqa.xyz:443").replace(/\/+$/, "");
const ACCESS_TOKEN_URL = process.env.ACCESS_TOKEN_URL || `${BASE_URL}/api/AccessToken/Post`;
const DEDUPE_API_URL = process.env.DEDUPE_API_URL || `${BASE_URL}/api/LeadCustomer/PostDedupeLead`;
const SUBMIT_API_URL = process.env.SUBMIT_API_URL || `${BASE_URL}/api/LeadCustomer/PostLeadCustomerV1`;

const USERNAME = process.env.VIVIFI_USERNAME || "";
const PASSWORD = process.env.VIVIFI_PASSWORD || "";
const CAMPAIGN_ID = Number(process.env.VIVIFI_CAMPAIGN_ID || 9192300);
const LENDER_NAME = process.env.LENDER_NAME || "vivifi";

// ------------ CONTROL ------------ //

const MAX_LEADS = 5000000;
const BATCH_SIZE = 300;
const MAX_WORKERS = 7;
const REQUEST_TIMEOUT = 30000; // ms
const BATCH_DELAY = 1000; // ms
const TOKEN_RETRY_DELAY = 15000; // ms

// --- TOKEN REFRESH CONTROL STATE --- //
let cachedToken = null;
let tokenExpiryTime = null;
const REFRESH_INTERVAL_MS = 110 * 60 * 1000; // 110 minutes (token valid for ~2 hours)

// ---------------- LOGGING ---------------- //

function log(level, message) {
  const timestamp = new Date().toISOString();
  console.log(`${timestamp} - ${level} - ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

      return `${pad2(day)}/${pad2(month)}/${year}`;
    }
  }

  return null;
}

function mapGender(gender) {
  const map = { male: 0, female: 1, other: 2, others: 2 };
  return map[(gender || "").toLowerCase()] ?? 0;
}

function mapIncomeType(emp) {
  const normalized = (emp || "").trim().toLowerCase();
  if (normalized === "self employed" || normalized === "self-employed" || normalized === "selfemployed") {
    return 2;
  }
  return 6; // Salaried
}

function shouldSkip(lead) {
  const required = ["phone", "pan", "dob", "gender", "name"];
  for (const field of required) {
    if (!lead[field]) return "MISSING_REQUIRED_FIELD";
  }
  if (formatDob(lead.dob) === null) return "INVALID_DOB";

  if (lead.processed && Array.isArray(lead.processed)) {
    const hasAlreadyProcessed = lead.processed.some((entry) =>
      String(entry).toLowerCase().startsWith(LENDER_NAME.toLowerCase())
    );
    if (hasAlreadyProcessed) return "ALREADY_PROCESSED";
  }

  const emp = (lead.employment || "").trim().toLowerCase();
  if (emp === "self employed" || emp === "selfemployed" || emp === "self-employed") {
    return "SELF_EMPLOYED";
  }
  if (emp !== "salaried") return "INVALID_EMPLOYMENT";

  const incomeVal = parseFloat(lead.income || 0);
  if (isNaN(incomeVal) || incomeVal < 25000) return "LOW_INCOME";

  const state = (lead.state || "").trim().toLowerCase();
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
  const isNorthEast = northEastStates.includes(state);

  if (isJK || isNorthEast) return "EXCLUDED_STATE";

  return false;
}

// ---------------- TOKEN MANAGEMENT ---------------- //

async function getAccessToken(forceRefresh = false) {
  const currentTime = Date.now();

  if (!forceRefresh && cachedToken && tokenExpiryTime && currentTime < tokenExpiryTime) {
    return cachedToken;
  }

  if (!USERNAME || !PASSWORD) {
    throw new Error("VIVIFI_USERNAME or VIVIFI_PASSWORD missing in environment");
  }

  log(
    "INFO",
    cachedToken ? "🔄 Refreshing Vivifi Access Token..." : "🔑 Fetching Initial Vivifi Access Token..."
  );

  try {
    const res = await axios.post(
      ACCESS_TOKEN_URL,
      { UserName: USERNAME, Password: PASSWORD },
      { headers: { "Content-Type": "application/json" }, timeout: REQUEST_TIMEOUT }
    );

    const token = res.data?.Message;
    if (!token) {
      throw new Error(`AccessToken missing in response: ${JSON.stringify(res.data)}`);
    }

    cachedToken = token;
    tokenExpiryTime = Date.now() + REFRESH_INTERVAL_MS;

    log("INFO", "✅ Vivifi Access Token cached successfully.");
    return cachedToken;
  } catch (err) {
    const status = err.response?.status || "NO_STATUS";
    const body = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    log("ERROR", `Token request failed [HTTP ${status}] URL=${ACCESS_TOKEN_URL} User=${USERNAME}: ${body}`);
    throw err;
  }
}

function parseErrorMessage(err) {
  const raw = err?.response?.data;
  if (raw && typeof raw.Message === "string") {
    try {
      return JSON.parse(raw.Message);
    } catch (_) {
      return raw;
    }
  }
  return raw || { error: err.message || "Unknown error" };
}

// ---------------- PAYLOAD ---------------- //

function buildPayload(doc, leadReferenceId = "") {
  const [first, last] = splitName(doc);
  const dobFormatted = formatDob(doc.dob);

  const personalDetails = {
    FirstName: first,
    LastName: last,
    Email: doc.email || "NA",
    PhoneNumber: String(doc.phone),
    DateOfBirth: dobFormatted,
    Gender: mapGender(doc.gender),
    PanNumber: String(doc.pan).toUpperCase(),
  };

  if (leadReferenceId) {
    personalDetails.LeadReferenceID = leadReferenceId;
  }

  const addressDetails = {
    ResidenceType: 1,
  };
  if (doc.pincode) {
    addressDetails.PinCode = String(doc.pincode);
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

function extractSubmitOutcome(submitData) {
  if (!Array.isArray(submitData)) {
    return { outcome: "UNKNOWN", redirectionUrl: "" };
  }

  let redirectionUrl = "";
  let messageText = "";

  for (const item of submitData) {
    if (item?.Type === "RedirectionUrl" && item?.Message) {
      redirectionUrl = item.Message;
    }
    if (item?.Type === "Message" && item?.Message) {
      messageText = item.Message;
    }
  }

  if (messageText.toLowerCase().includes("accepted") || redirectionUrl) {
    return { outcome: "ACCEPTED", redirectionUrl };
  }
  if (messageText.toLowerCase().includes("declined")) {
    return { outcome: "DECLINED", redirectionUrl: "" };
  }

  return { outcome: messageText || "SUBMITTED", redirectionUrl };
}

// ---------------- 2-STEP WORKER ---------------- //

async function sendLead(lead, initialToken) {
  let token = initialToken;
  const dedupePayload = buildPayload(lead);

  let dedupeStatus = null;
  let dedupeResponse = null;
  let leadReferenceId = "";
  let decisionCode = null;
  let dedupePassed = false;

  // STEP 1: DEDUPE CHECK
  try {
    let dedupeRes;
    try {
      dedupeRes = await axios.post(DEDUPE_API_URL, dedupePayload, {
        headers: { "Content-Type": "application/json", AccessToken: token },
        timeout: REQUEST_TIMEOUT,
      });
    } catch (firstDedupeErr) {
      const parsedErr = parseErrorMessage(firstDedupeErr);
      if (firstDedupeErr.response?.status === 401 && parsedErr?.ReasonCode === 22) {
        token = await getAccessToken(true);
        dedupeRes = await axios.post(DEDUPE_API_URL, dedupePayload, {
          headers: { "Content-Type": "application/json", AccessToken: token },
          timeout: REQUEST_TIMEOUT,
        });
      } else {
        throw firstDedupeErr;
      }
    }

    dedupeStatus = dedupeRes.status;
    dedupeResponse = dedupeRes.data;
    leadReferenceId = dedupeResponse?.LeadReferenceID || "";
    decisionCode = dedupeResponse?.DecisionCode ?? null;

    dedupePassed =
      dedupeStatus === 200 &&
      Boolean(leadReferenceId) &&
      (decisionCode === 10 || decisionCode === 30);
  } catch (err) {
    dedupeStatus = err.response?.status || null;
    dedupeResponse = parseErrorMessage(err);
    leadReferenceId = err.response?.data?.LeadReferenceID || "";
    decisionCode = err.response?.data?.DecisionCode ?? null;
    log("WARN", `Dedupe failed [${dedupeStatus || "ERR"}] for ${lead.name}: ${JSON.stringify(dedupeResponse)}`);
  }

  let submitStatus = null;
  let submitResponse = null;
  let finalStatus = "DEDUPE_REJECTED_OR_FAILED";
  let outcome = "NOT_SUBMITTED";
  let redirectionUrl = "";

  // STEP 2: SUBMIT LEAD ONLY IF DEDUPE PASSED
  if (dedupePassed) {
    const submitPayload = buildPayload(lead, leadReferenceId);

    try {
      let submitRes;
      try {
        submitRes = await axios.post(SUBMIT_API_URL, submitPayload, {
          headers: { "Content-Type": "application/json", AccessToken: token },
          timeout: REQUEST_TIMEOUT,
        });
      } catch (firstSubmitErr) {
        const parsedErr = parseErrorMessage(firstSubmitErr);
        if (firstSubmitErr.response?.status === 401 && parsedErr?.ReasonCode === 22) {
          token = await getAccessToken(true);
          submitRes = await axios.post(SUBMIT_API_URL, submitPayload, {
            headers: { "Content-Type": "application/json", AccessToken: token },
            timeout: REQUEST_TIMEOUT,
          });
        } else {
          throw firstSubmitErr;
        }
      }

      submitStatus = submitRes.status;
      submitResponse = submitRes.data;
      finalStatus = "SUBMITTED";

      const parsedOutcome = extractSubmitOutcome(submitResponse);
      outcome = parsedOutcome.outcome;
      redirectionUrl = parsedOutcome.redirectionUrl;
    } catch (err) {
      submitStatus = err.response?.status || null;
      submitResponse = parseErrorMessage(err);
      finalStatus = "SUBMIT_FAILED";
      outcome = "SUBMIT_ERROR";
      log("WARN", `Submit failed [${submitStatus || "ERR"}] for ${lead.name}: ${JSON.stringify(submitResponse)}`);
    }
  }

  try {
    await responseCol.insertOne({
      phone: lead.phone,
      pan: lead.pan,
      name: lead.name,
      lead_reference_id: leadReferenceId || null,
      decision_code: decisionCode,
      dedupe_passed: dedupePassed,
      dedupe_status: dedupeStatus,
      dedupe_response: dedupeResponse,
      submit_status: submitStatus,
      submit_response: submitResponse,
      outcome,
      redirection_url: redirectionUrl || null,
      status: finalStatus,
      createdAt: new Date().toISOString().slice(0, 10),
    });
  } catch (dbError) {
    log("ERROR", `Failed to insert log in responseCol: ${dbError.message}`);
  }

  try {
    await leadCol.updateOne(
      { _id: lead._id },
      {
        $addToSet: {
          processed: `${LENDER_NAME}:${finalStatus.toLowerCase()}`,
        },
      }
    );
  } catch (dbError) {
    log("ERROR", `Failed to update processed status in leadCol: ${dbError.message}`);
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
  let token = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      token = await getAccessToken(attempt > 1);
      break;
    } catch (err) {
      if (attempt === 3) {
        log("ERROR", `Skipping batch of ${batch.length} leads after 3 token failures. Waiting ${TOKEN_RETRY_DELAY}ms...`);
        await sleep(TOKEN_RETRY_DELAY);
        return 0;
      }
      log("WARN", `Token attempt ${attempt} failed, retrying in ${TOKEN_RETRY_DELAY}ms...`);
      await sleep(TOKEN_RETRY_DELAY);
    }
  }

  return runWithConcurrencyLimit(batch, MAX_WORKERS, (lead) => sendLead(lead, token));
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
      log("INFO", `Scanned ${total} records... (Queue for API: ${batch.length}, Total Skipped: ${skipped})`);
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
      log("INFO", `🚀 Processing batch of ${batch.length} leads through dedupe + submit...`);
      processed += await processBatch(batch);
      batch = [];
      await sleep(BATCH_DELAY);
    }
  }

  if (batch.length) {
    log("INFO", `🚀 Processing final batch of ${batch.length} leads through dedupe + submit...`);
    processed += await processBatch(batch);
  }

  if (skippedBulkOps.length > 0) {
    await leadCol.bulkWrite(skippedBulkOps);
    skippedBulkOps = [];
  }

  log("INFO", "----- SUMMARY -----");
  log("INFO", `TOTAL UNPROCESSED FETCHED : ${total}`);
  log("INFO", `PROCESSED (ATTEMPTED)     : ${processed}`);
  log("INFO", `TOTAL SKIPPED (UPDATED DB)  : ${skipped}`);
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
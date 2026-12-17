const { MongoClient } = require("mongodb");
const axios = require("axios");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI_COVER;
const DB_NAME = "coverloop";

const LEAD_COLLECTION = "keshva";
const RESPONSE_COLLECTION = "cover_vivi2";

// Base host: Stage ke liye https://stageapi.finextqa.xyz:443 ya prod host jo Vivifi confirm kare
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
const LENDER_NAME = "flexsalary";

// ------------ CONTROL ------------ //

const MAX_LEADS = 10; // Change to 5000000 after verifying test run
const BATCH_SIZE = 300;
const MAX_WORKERS = 7;
const REQUEST_TIMEOUT = 30000; // ms
const BATCH_DELAY = 1000; // ms

// --- TOKEN REFRESH CONTROL STATE --- //
let cachedToken = null;
let tokenExpiryTime = null;
let tokenPromise = null;
const REFRESH_INTERVAL_MS = 110 * 60 * 1000; // 110 minutes in milliseconds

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
  let last = parts.length > 1 ? parts.slice(1).join(" ") : "";

  if (!last) {
    last = "NA";
  }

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
      { regex: /^(\d{2})\/(\d{2})\/(\d{4})$/, order: ["m", "d", "y"] },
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

      return `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`;
    }
  }

  return null;
}

function mapGender(gender) {
  const map = { male: 0, female: 1, other: 2 };
  return map[(gender || "").toLowerCase()] ?? 0;
}

function mapIncomeType(emp) {
  return emp && emp.toLowerCase() === "self employed" ? 2 : 6;
}

// Detailed shouldSkip logic
function shouldSkip(lead) {
  const required = ["phone", "pan", "dob", "gender", "name", "pincode"];
  for (const field of required) {
    if (!lead[field]) return `MISSING_REQUIRED_FIELD_${field.toUpperCase()}`;
  }

  const pin = String(lead.pincode).trim();
  if (!/^\d{6}$/.test(pin)) return "INVALID_PINCODE";

  if (formatDob(lead.dob) === null) return "INVALID_DOB";

  if (lead.processed && Array.isArray(lead.processed)) {
    const hasAlreadyProcessed = lead.processed.some((lender) =>
      String(lender).toLowerCase().startsWith(LENDER_NAME.toLowerCase())
    );
    if (hasAlreadyProcessed) return "ALREADY_PROCESSED";
  }

  const emp = (lead.employment || "").trim().toLowerCase();
  if (
    emp === "self employed" ||
    emp === "selfemployed" ||
    emp === "self-employed"
  ) {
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

// ---------------- TOKEN MANAGEMENT WITH AUTO REFRESH ---------------- //

async function getAccessToken(forceRefresh = false) {
  const currentTime = Date.now();

  if (
    !forceRefresh &&
    cachedToken &&
    tokenExpiryTime &&
    currentTime < tokenExpiryTime
  ) {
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
          ? "🔄 401 received or forced refresh. Fetching new Access Token..."
          : cachedToken
            ? "🔄 Token expired (110 mins reached). Refreshing Access Token..."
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
        throw new Error(
          `AccessToken missing in response: ${JSON.stringify(res.data)}`
        );
      }

      cachedToken = token;
      tokenExpiryTime = Date.now() + REFRESH_INTERVAL_MS;

      log("INFO", "✅ New Access Token generated and cached successfully.");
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

  const personalDetails = {
    FirstName: first,
    LastName: last,
    Email: doc.email || "NA",
    PhoneNumber: String(doc.phone).trim(),
    DateOfBirth: dobFormatted,
    Gender: mapGender(doc.gender),
    PanNumber: String(doc.pan).trim().toUpperCase(),
  };

  if (leadReferenceId) {
    personalDetails.LeadReferenceID = leadReferenceId;
  }

  return {
    Campaign: {
      CampaignId: CAMPAIGN_ID,
      IsMobile: false,
    },
    PersonalDetails: personalDetails,
    CustomerAddressDetails: {
      ResidenceType: 1,
      PinCode: String(doc.pincode).trim(),
    },
    CustomerIncomeDetails: {
      IncomeType: mapIncomeType(doc.employment),
      GrossIncome: parseFloat(doc.income || 0),
    },
    CustomerBankDetails: {
      AccountType: 10,
    },
  };
}

function parseSubmitOutcome(submitData) {
  let accepted = false;
  let redirectionUrl = null;
  let message = null;

  if (Array.isArray(submitData)) {
    for (const item of submitData) {
      if (item?.Type === "Message") {
        message = item.Message || null;
        if (
          item.ReasonCode === 0 ||
          String(item.Message || "")
            .toLowerCase()
            .includes("accepted")
        ) {
          accepted = true;
        }
      }
      if (item?.Type === "RedirectionUrl" && item.Message) {
        redirectionUrl = item.Message;
      }
    }
  }

  return { accepted, redirectionUrl, message };
}

// ---------------- API CALL HELPER WITH 401 RETRY ---------------- //

async function postWithTokenRetry(url, payload, leadName, stepLabel, attempt = 1) {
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
    return { ok: true, status: res.status, data: res.data };
  } catch (axiosError) {
    if (axiosError.response?.status === 401 && attempt === 1) {
      log(
        "WARN",
        `401 Unauthorized on ${stepLabel} for ${leadName}. Refreshing token & retrying...`
      );
      cachedToken = null;
      await getAccessToken(true);
      return postWithTokenRetry(url, payload, leadName, stepLabel, 2);
    }

    if (axiosError.response) {
      return {
        ok: false,
        status: axiosError.response.status,
        data: axiosError.response.data,
      };
    }

    if (axiosError.request) {
      return {
        ok: false,
        status: null,
        data: { error: "No response received from Vivifi API (Timeout/Network)" },
      };
    }

    return {
      ok: false,
      status: null,
      data: { error: axiosError.message },
    };
  }
}

// ---------------- WORKER (2-STEP: DEDUPE -> SUBMIT) ---------------- //

async function sendLead(lead) {
  log("INFO", `Processing 2-step flow for: ${lead.name}`);

  // Step 1: PostDedupeLead
  const dedupePayload = buildPayload(lead);
  const dedupeRes = await postWithTokenRetry(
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

  // Step 2: PostLeadCustomerV1 only when dedupe passes (DecisionCode 10 or 30) and LeadReferenceID is present
  const dedupePassed =
    dedupeRes.ok &&
    (decisionCode === 10 || decisionCode === 30) &&
    Boolean(leadReferenceId);

  if (dedupePassed) {
    const submitPayload = buildPayload(lead, leadReferenceId);
    submitRes = await postWithTokenRetry(
      SUBMIT_API_URL,
      submitPayload,
      lead.name,
      "PostLeadCustomerV1"
    );

    const parsed = parseSubmitOutcome(submitRes.data);
    redirectionUrl = parsed.redirectionUrl;
    submitMessage = parsed.message;

    if (submitRes.status === 201 && parsed.accepted) {
      finalStatus = "ACCEPTED";
    } else {
      finalStatus = "REJECTED";
    }
  } else {
    finalStatus = "REJECTED";
  }

  const nowIso = new Date().toISOString();

  // 1. Response collection log
  try {
    await responseCol.insertOne({
      phone: lead.phone,
      pan: lead.pan,
      name: lead.name,
      status: finalStatus,
      decision_code: decisionCode ?? null,
      lead_reference_id: leadReferenceId || null,
      redirection_url: redirectionUrl,
      submit_message: submitMessage,
      dedupe_response: dedupeRes.data,
      submit_response: submitRes ? submitRes.data : null,
      createdAt: nowIso.slice(0, 10),
    });
  } catch (dbError) {
    log("ERROR", `Failed to insert log in responseCol: ${dbError.message}`);
  }

  // 2. keshva mein processed + refer.flexsalary update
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
            redirectionUrl,
            submitMessage,
            dedupe: {
              ok: dedupeRes.ok,
              httpStatus: dedupeRes.status,
              response: dedupeRes.data,
            },
            submit: submitRes
              ? {
                  ok: submitRes.ok,
                  httpStatus: submitRes.status,
                  response: submitRes.data,
                }
              : null,
            updatedAt: nowIso,
          },
        },
      }
    );
  } catch (dbError) {
    log(
      "ERROR",
      `Failed to update refer/processed in leadCol: ${dbError.message}`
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

      if (currentIndex >= items.length) {
        break;
      }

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
  return runWithConcurrencyLimit(batch, MAX_WORKERS, (lead) =>
    sendLead(lead)
  );
}

// ---------------- MAIN PROCESS ---------------- //

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processLeads() {
  log("INFO", "🔍 Fetching unprocessed leads from MongoDB...");

  const query = {
    $or: [
      { processed: { $exists: false } },
      { processed: { $regex: "^((?!flexsalary).)*$", $options: "i" } },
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
  log("INFO", `PROCESSED (API SENT)      : ${processed}`);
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
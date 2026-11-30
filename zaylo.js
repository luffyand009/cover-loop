
require("dotenv").config();

const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const XLSX = require("xlsx");
const { MongoClient } = require("mongodb");

// ==================================================
// 1. CONFIGURATION
// ==================================================

const MONGO_URI = process.env.MONGO_URI;
const DB_NAME = process.env.DB_NAME || "coverloop";

// Screenshot ke according
const LEAD_COLLECTION = process.env.LEAD_COLLECTION || "zy";
const RESPONSE_COLLECTION =
  process.env.ZAYLO_RESPONSE_COLLECTION || "zaylo_responses";

const PINCODE_EXCEL_PATH =
  process.env.PINCODE_EXCEL_PATH ||
  path.join(__dirname, "pincodes.xlsx");

const PINCODE_SHEET_NAME = process.env.PINCODE_SHEET_NAME || "";
const PINCODE_COLUMN_NAME = process.env.PINCODE_COLUMN_NAME || "pincode";

const DAILY_LIMIT = Number(
  process.argv[2] || process.env.DAILY_LIMIT || 1000
);

const BATCH_LIMIT = Number(process.env.BATCH_SIZE || 50);

const POLL_INTERVAL_MS = Number(
  process.env.POLL_INTERVAL_MS || 60000
);

const MIN_AGE = Number(process.env.ZAYLO_MIN_AGE || 22);
const MAX_AGE = Number(process.env.ZAYLO_MAX_AGE || 55);
const MIN_SALARY = Number(process.env.ZAYLO_MIN_SALARY || 35000);

const RETRY_DELAY_MS = Number(
  process.env.RETRY_DELAY_MS || 300000
);

// Lock automatically expires after 15 minutes
const LOCK_TIMEOUT_MS = 15 * 60 * 1000;

const ZAYLO_CONFIG = {
  BRAND: "ZAYLO_LOAN",

  BASE_URL:
    process.env.ZAYLO_BASE_URL ||
    "https://backend.zayloloan.com/api/third-party/loan-aggregator",

  API_KEY: process.env.ZAYLO_API_KEY,

  ENCRYPTION_KEY: process.env.ZAYLO_ENCRYPTION_KEY,

  DEFAULT_CONSENT_IP:
    process.env.ZAYLO_DEFAULT_CONSENT_IP || "72.60.205.182",

  DELAY_BETWEEN_LEADS_MS: Number(
    process.env.DELAY_BETWEEN_LEADS_MS || 1500
  ),
};

let isShuttingDown = false;
let allowedPincodeSet = new Set();

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ==================================================
// 2. VALIDATE CONFIGURATION
// ==================================================

function validateConfig() {
  if (!MONGO_URI) {
    throw new Error("MONGO_URI missing in .env");
  }

  if (!ZAYLO_CONFIG.API_KEY) {
    throw new Error("ZAYLO_API_KEY missing in .env");
  }

  if (!ZAYLO_CONFIG.ENCRYPTION_KEY) {
    throw new Error("ZAYLO_ENCRYPTION_KEY missing in .env");
  }

  if (
    !Number.isInteger(DAILY_LIMIT) ||
    DAILY_LIMIT < 1 ||
    !Number.isInteger(BATCH_LIMIT) ||
    BATCH_LIMIT < 1
  ) {
    throw new Error("Invalid DAILY_LIMIT or BATCH_SIZE");
  }
}

// ==================================================
// 3. LOAD PINCODES FROM EXCEL
// ==================================================

function loadPincodesFromExcel() {
  const pincodes = new Set();

  try {
    if (!fs.existsSync(PINCODE_EXCEL_PATH)) {
      console.warn("Pincode Excel file not found:", PINCODE_EXCEL_PATH);
      return pincodes;
    }

    const workbook = XLSX.readFile(PINCODE_EXCEL_PATH);

    const sheetName =
      PINCODE_SHEET_NAME || workbook.SheetNames[0];

    const sheet = workbook.Sheets[sheetName];

    if (!sheet) {
      throw new Error("Pincode sheet not found: " + sheetName);
    }

    const rows = XLSX.utils.sheet_to_json(sheet, {
      defval: "",
      raw: false,
    });

    const targetColumn = PINCODE_COLUMN_NAME.toLowerCase().trim();

    for (const row of rows) {
      let rawPin = "";

      for (const [key, value] of Object.entries(row)) {
        if (key.toLowerCase().trim() === targetColumn) {
          rawPin = value;
          break;
        }
      }

      if (!rawPin) {
        rawPin = Object.values(row)[0];
      }

      const pin = String(rawPin || "")
        .replace(/\D/g, "")
        .trim();

      if (/^\d{6}$/.test(pin)) {
        pincodes.add(pin);
      }
    }

    console.log(
      `Loaded ${pincodes.size} pincodes from Excel`
    );

  } catch (err) {
    console.error("Pincode loading error:", err.message);
    throw err;
  }

  return pincodes;
}

// ==================================================
// 4. ENCRYPTION / DECRYPTION
// ==================================================

function getDerivedKey() {
  return crypto
    .createHash("sha256")
    .update(ZAYLO_CONFIG.ENCRYPTION_KEY, "utf8")
    .digest();
}

function encryptPayload(payload) {
  const iv = crypto.randomBytes(16);

  const plaintext = JSON.stringify({
    ...payload,
    timestamp: Date.now(),
  });

  const cipher = crypto.createCipheriv(
    "aes-256-cbc",
    getDerivedKey(),
    iv
  );

  const encryptedHex =
    cipher.update(plaintext, "utf8", "hex") +
    cipher.final("hex");

  return Buffer.from(
    `${iv.toString("hex")}:${encryptedHex}`
  ).toString("base64url");
}

function decryptPayload(data) {
  const decoded = Buffer.from(data, "base64url").toString("utf8");

  const [ivHex, encryptedHex] = decoded.split(":");

  if (!ivHex || !encryptedHex) {
    throw new Error("Invalid encrypted response");
  }

  const decipher = crypto.createDecipheriv(
    "aes-256-cbc",
    getDerivedKey(),
    Buffer.from(ivHex, "hex")
  );

  const decrypted =
    decipher.update(encryptedHex, "hex", "utf8") +
    decipher.final("utf8");

  return JSON.parse(decrypted);
}

// ==================================================
// 5. API HELPER
// ==================================================

async function postEncrypted(endpoint, payload) {
  const encryptedData = encryptPayload(payload);

  const response = await fetch(
    `${ZAYLO_CONFIG.BASE_URL}${endpoint}`,
    {
      method: "POST",

      headers: {
        "Content-Type": "application/json",
        "x-api-key": ZAYLO_CONFIG.API_KEY,
      },

      body: JSON.stringify({
        data: encryptedData,
      }),

      signal: AbortSignal.timeout(60000),
    }
  );

  const rawJson = await response.json();

  let body = rawJson;

  if (rawJson && typeof rawJson.data === "string") {
    body = decryptPayload(rawJson.data);
  }

  return {
    httpStatus: response.status,
    ok: response.ok,
    body,
  };
}

// ==================================================
// 6. DOB AND AGE VALIDATION
// ==================================================

function parseDobDate(rawDob) {
  if (!rawDob) return null;

  if (
    rawDob instanceof Date &&
    !Number.isNaN(rawDob.getTime())
  ) {
    return rawDob;
  }

  const str = String(rawDob).trim();

  let match = str.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/
  );

  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    const dt = new Date(Date.UTC(year, month - 1, day));

    if (
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day
    ) return null;

    return dt;
  }

  match = str.match(
    /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/
  );

  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);

    const dt = new Date(Date.UTC(year, month - 1, day));

    if (
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day
    ) return null;

    return dt;
  }

  const parsed = new Date(str);

  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatDob(rawDob) {
  const dt = parseDobDate(rawDob);

  if (!dt) return "";

  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");

  return `${yyyy}-${mm}-${dd}`;
}

function calculateAge(rawDob) {
  const dob = parseDobDate(rawDob);

  if (!dob) return null;

  const now = new Date();

  let age = now.getUTCFullYear() - dob.getUTCFullYear();

  const monthDiff =
    now.getUTCMonth() - dob.getUTCMonth();

  if (
    monthDiff < 0 ||
    (monthDiff === 0 &&
      now.getUTCDate() < dob.getUTCDate())
  ) {
    age--;
  }

  return age;
}

// ==================================================
// 7. NAME EXTRACTION
// ==================================================

function extractFullName(doc) {
  const direct = String(
    doc.name || doc.fullName || doc.full_name || ""
  ).trim();

  if (direct) return direct;

  const first = String(
    doc.first_name || doc.firstName || ""
  ).trim();

  const last = String(
    doc.last_name || doc.lastName || ""
  ).trim();

  return [first, last].filter(Boolean).join(" ").trim();
}

// ==================================================
// 8. LEAD VALIDATION
// ==================================================

function normalizeAndValidateLead(doc) {
  const fullName = extractFullName(doc)
    .split(/\s+/)
    .filter(Boolean);

  const first_name = String(
    doc.first_name || doc.firstName || fullName[0] || ""
  ).trim();

  const last_name = String(
    doc.last_name ||
    doc.lastName ||
    (fullName.length > 1
      ? fullName.slice(1).join(" ")
      : "Kumar")
  ).trim();

  const pan = String(
    doc.pan || doc.panNumber || doc.pan_number || ""
  ).trim().toUpperCase();

  const mobile = String(
    doc.mobile || doc.phone || doc.phoneNumber || ""
  )
    .replace(/\D/g, "")
    .slice(-10);

  const personal_email = String(
    doc.personal_email || doc.email || ""
  ).trim();

  const rawDob =
    doc.dob || doc.dateOfBirth || doc.date_of_birth;

  const dob = formatDob(rawDob);
  const age = calculateAge(rawDob);

  const salary = Number(
    String(
      doc.salary ||
      doc.monthlyIncome ||
      doc.monthly_income ||
      doc.income ||
      "0"
    ).replace(/[^0-9.]/g, "")
  );

  const empRaw = String(
    doc.employment_type ||
    doc.employmentType ||
    doc.employment ||
    "SALARIED"
  ).toUpperCase();

  const employment_type = empRaw.includes("SELF")
    ? "SELF_EMPLOYED"
    : "SALARIED";

  const modeRaw = String(
    doc.salary_mode || doc.salaryMode || "BANK"
  ).toUpperCase();

  const salary_mode =
    modeRaw === "CASH" ? "CASH" : "BANK";

  const pincode = String(
    doc.pincode || doc.pinCode || doc.pin || ""
  )
    .replace(/\D/g, "")
    .slice(0, 6);

  if (!first_name || !last_name) {
    return { valid: false, reason: "Missing name" };
  }

  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
    return { valid: false, reason: "Invalid PAN" };
  }

  if (!/^[6-9]\d{9}$/.test(mobile)) {
    return { valid: false, reason: "Invalid mobile" };
  }

  if (!personal_email.includes("@")) {
    return { valid: false, reason: "Invalid email" };
  }

  if (!dob) {
    return { valid: false, reason: "Invalid DOB" };
  }

  if (age === null || age < MIN_AGE || age > MAX_AGE) {
    return {
      valid: false,
      reason: `Age outside ${MIN_AGE}-${MAX_AGE}: ${age}`,
    };
  }

  if (
    !Number.isFinite(salary) ||
    salary < MIN_SALARY
  ) {
    return {
      valid: false,
      reason: `Salary below ${MIN_SALARY}`,
    };
  }

  if (allowedPincodeSet.size > 0) {
    if (
      !/^\d{6}$/.test(pincode) ||
      !allowedPincodeSet.has(pincode)
    ) {
      return {
        valid: false,
        reason: `Unserviceable pincode: ${pincode || "MISSING"}`,
      };
    }
  }

  const cleanPayload = {
    first_name,
    last_name,
    pan,
    mobile,
    consent: true,

    consent_ip:
      doc.consent_ip ||
      doc.ipAddress ||
      ZAYLO_CONFIG.DEFAULT_CONSENT_IP,

    consent_timestamp: doc.consent_timestamp
      ? Number(doc.consent_timestamp)
      : Date.now(),

    personal_email,
    dob,
    employment_type,
    salary,
    salary_mode,
  };

  if (pincode.length === 6) {
    cleanPayload.pincode = pincode;
  }

  return {
    valid: true,
    payload: cleanPayload,
  };
}

// ==================================================
// 9. PROCESS ONE LEAD
// ==================================================

async function processSingleLead(doc) {
  const validation = normalizeAndValidateLead(doc);

  if (!validation.valid) {
    return {
      status: "SKIPPED_INVALID",
      success: false,
      reason: validation.reason,
    };
  }

  const leadData = validation.payload;

  // STEP 1: CREATE LEAD

  const createRes = await postEncrypted(
    "/create-lead",
    leadData
  );

  if (
    createRes.httpStatus === 401 ||
    createRes.httpStatus === 403
  ) {
    throw new Error(
      `CRITICAL_AUTH_ERROR: HTTP ${createRes.httpStatus}`
    );
  }

  const createBody = createRes.body || {};

  const leadStatus = String(
    createBody.status || createBody.leadStatus || ""
  ).toUpperCase();

  // IMPORTANT:
  // ALREADY_EXISTS par offer API call nahi hogi.

  if (leadStatus === "ALREADY_EXISTS") {
    return {
      status: "ALREADY_EXISTS_SKIPPED",
      success: true,
      unique_id: createBody.unique_id || null,
      leadStatus,
      eligible: false,
      eligibleAmount: 0,
      reason: "Lead already exists at Zaylo",
    };
  }

  if (
    !createRes.ok ||
    !createBody.success ||
    !createBody.unique_id
  ) {
    return {
      status: "CREATE_LEAD_FAILED",
      success: false,
      httpStatus: createRes.httpStatus,
      response: createBody,
    };
  }

  const unique_id = createBody.unique_id;

  // STEP 2: GET OFFER

  const offerRes = await postEncrypted("/offer", {
    unique_id,
  });

  if (!offerRes.ok || !offerRes.body?.success) {
    return {
      status: "OFFER_API_FAILED",
      success: false,
      unique_id,
      leadStatus,
      httpStatus: offerRes.httpStatus,
      response: offerRes.body,
    };
  }

  if (!offerRes.body.eligible) {
    return {
      status: "OFFER_REJECTED",
      success: true,
      unique_id,
      leadStatus,
      eligible: false,
      eligibleAmount: 0,
      reason:
        offerRes.body.message || "Lead is not eligible",
    };
  }

  const eligibleAmount = offerRes.body.eligibleAmount;

  // STEP 3: SSO LOGIN

  const ssoRes = await postEncrypted("/sso-login", {
    unique_id,
  });

  if (
    !ssoRes.ok ||
    !ssoRes.body?.success ||
    !ssoRes.body?.redirectUrl
  ) {
    return {
      status: "SSO_LOGIN_FAILED",
      success: false,
      unique_id,
      leadStatus,
      eligible: true,
      eligibleAmount,
      httpStatus: ssoRes.httpStatus,
      response: ssoRes.body,
    };
  }

  return {
    status: "COMPLETED",
    success: true,
    unique_id,
    leadStatus,
    eligible: true,
    eligibleAmount,
    redirectUrl: ssoRes.body.redirectUrl,
  };
}

// ==================================================
// 10. PENDING LEAD QUERY
// ==================================================

function buildPendingQuery(now) {
  const conditions = [
    {
      "lenders.zaylo.processed": { $ne: true },
    },

    {
      $expr: {
        $gte: [
          {
            $convert: {
              input: {
                $replaceAll: {
                  input: {
                    $toString: {
                      $ifNull: [
                        "$salary",
                        {
                          $ifNull: [
                            "$monthlyIncome",
                            {
                              $ifNull: [
                                "$monthly_income",
                                { $ifNull: ["$income", "0"] },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  },
                  find: ",",
                  replacement: "",
                },
              },
              to: "double",
              onError: 0,
              onNull: 0,
            },
          },
          MIN_SALARY,
        ],
      },
    },

    // Retry only when retry time has passed
    {
      $or: [
        { "lenders.zaylo.nextRetryAt": { $exists: false } },
        { "lenders.zaylo.nextRetryAt": null },
        { "lenders.zaylo.nextRetryAt": { $lte: now } },
      ],
    },

    // Ignore active locks
    {
      $or: [
        { "lenders.zaylo.processing": { $ne: true } },
        {
          "lenders.zaylo.processingAt": {
            $lte: new Date(now.getTime() - LOCK_TIMEOUT_MS),
          },
        },
      ],
    },
  ];

  if (allowedPincodeSet.size > 0) {
    const pins = Array.from(allowedPincodeSet);

    const allPins = [
      ...pins,
      ...pins.map(Number),
    ];

    conditions.push({
      $or: [
        { pincode: { $in: allPins } },
        { pinCode: { $in: allPins } },
        { pin: { $in: allPins } },
      ],
    });
  }

  return { $and: conditions };
}

// ==================================================
// 11. ATOMIC LEAD LOCK
// ==================================================

async function claimLead(collection, doc) {
  const now = new Date();

  const staleTime = new Date(
    now.getTime() - LOCK_TIMEOUT_MS
  );

  const result = await collection.updateOne(
    {
      _id: doc._id,

      "lenders.zaylo.processed": { $ne: true },

      $or: [
        { "lenders.zaylo.nextRetryAt": { $exists: false } },
        { "lenders.zaylo.nextRetryAt": null },
        { "lenders.zaylo.nextRetryAt": { $lte: now } },
      ],

      $and: [
        {
          $or: [
            { "lenders.zaylo.processing": { $ne: true } },
            {
              "lenders.zaylo.processingAt": {
                $lte: staleTime,
              },
            },
          ],
        },
      ],
    },

    {
      $set: {
        "lenders.zaylo.processing": true,
        "lenders.zaylo.processingAt": now,
      },
    }
  );

  return result.modifiedCount === 1;
}

// ==================================================
// 12. SAVE FINAL RESULT
// ==================================================

async function saveLeadResult(collection, doc, result) {
  const now = new Date();

  await collection.updateOne(
    {
      _id: doc._id,
      "lenders.zaylo.processing": true,
    },

    {
      $set: {
        "lenders.zaylo": {
          ...result,
          processed: true,
          processing: false,
          processedAt: now,
          nextRetryAt: null,
        },
      },
    }
  );
}

// ==================================================
// 13. RELEASE LOCK AFTER ERROR
// ==================================================

async function releaseLeadLock(collection, doc, error) {
  const now = new Date();

  await collection.updateOne(
    {
      _id: doc._id,
      "lenders.zaylo.processing": true,
      "lenders.zaylo.processed": { $ne: true },
    },

    {
      $set: {
        "lenders.zaylo.processing": false,
        "lenders.zaylo.lastError": String(error).slice(0, 1000),
        "lenders.zaylo.nextRetryAt": new Date(
          now.getTime() + RETRY_DELAY_MS
        ),
      },

      $unset: {
        "lenders.zaylo.processingAt": "",
      },
    }
  );
}

// ==================================================
// 14. MAIN WORKER
// ==================================================

async function startWorker() {
  validateConfig();

  allowedPincodeSet = loadPincodesFromExcel();

  console.log("==========================================");
  console.log("       ZAYLO LOAN WORKER STARTED");
  console.log("==========================================");

  console.log("Daily Limit:", DAILY_LIMIT);
  console.log("Batch Size:", BATCH_LIMIT);
  console.log("Age:", MIN_AGE, "-", MAX_AGE);
  console.log("Minimum Salary:", MIN_SALARY);
  console.log("Pincodes:", allowedPincodeSet.size);
  console.log("Database:", DB_NAME);
  console.log("Collection:", LEAD_COLLECTION);
  console.log("Response Collection:", RESPONSE_COLLECTION);

  const client = new MongoClient(MONGO_URI, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 15000,
  });

  let totalProcessedToday = 0;

  try {
    await client.connect();

    console.log("\nMongoDB Connected Successfully");

    const db = client.db(DB_NAME);

    const collection = db.collection(LEAD_COLLECTION);

    const responseCollection = db.collection(
      RESPONSE_COLLECTION
    );

    await collection.createIndex({
      "lenders.zaylo.processed": 1,
      createdAt: -1,
    });

    await responseCollection.createIndex({
      userId: 1,
      createdAt: -1,
    });

    console.log("MongoDB indexes ready");

    while (
      !isShuttingDown &&
      totalProcessedToday < DAILY_LIMIT
    ) {
      const remaining = DAILY_LIMIT - totalProcessedToday;

      const limit = Math.min(
        BATCH_LIMIT,
        remaining
      );

      const pendingQuery = buildPendingQuery(new Date());

      const pendingLeads = await collection
        .find(pendingQuery)
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();

      if (!pendingLeads.length) {
        console.log(
          `No pending leads. Waiting ${POLL_INTERVAL_MS / 1000} seconds...`
        );

        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      console.log(
        `\nFound ${pendingLeads.length} pending leads`
      );

      for (let i = 0; i < pendingLeads.length; i++) {
        if (
          isShuttingDown ||
          totalProcessedToday >= DAILY_LIMIT
        ) {
          break;
        }

        const doc = pendingLeads[i];

        // ATOMIC LOCK: prevent duplicate processing

        const claimed = await claimLead(collection, doc);

        if (!claimed) {
          console.log("Already locked or processed:", doc._id);
          continue;
        }

        const mobile = doc.mobile || doc.phone || "N/A";
        const name = extractFullName(doc) || "N/A";

        console.log("\n------------------------------------------");

        console.log(
          `[${i + 1}/${pendingLeads.length}] Processing`
        );

        console.log("ID:", doc._id);
        console.log("Name:", name);
        console.log("Mobile:", mobile);

        try {
          const result = await processSingleLead(doc);

          console.log("Status:", result.status);
          console.log("Eligible:", result.eligible || false);
          console.log("Amount:", result.eligibleAmount || 0);

          // Save processed flag immediately

          await saveLeadResult(
            collection,
            doc,
            result
          );

          console.log("MongoDB: Processed status saved");

          // Store API response separately

          try {
            await responseCollection.insertOne({
              userId: doc._id,
              name,
              mobile,
              brand: ZAYLO_CONFIG.BRAND,
              status: result.status,
              success: result.success,
              result,
              createdAt: new Date(),
            });

            console.log("Response saved successfully");

          } catch (responseError) {
            console.error(
              "Response collection error:",
              responseError.message
            );
          }

          totalProcessedToday++;

        } catch (err) {
          console.error("Processing Error:", err.message);

          try {
            await releaseLeadLock(
              collection,
              doc,
              err.message
            );
          } catch (dbError) {
            console.error(
              "Lock release error:",
              dbError.message
            );
          }

          if (
            err.message.startsWith("CRITICAL_AUTH_ERROR")
          ) {
            console.error(
              "Authentication error. Worker stopping."
            );

            isShuttingDown = true;
            break;
          }
        }

        console.log(
          `Daily Progress: ${totalProcessedToday}/${DAILY_LIMIT}`
        );

        if (
          !isShuttingDown &&
          totalProcessedToday < DAILY_LIMIT
        ) {
          await sleep(
            ZAYLO_CONFIG.DELAY_BETWEEN_LEADS_MS
          );
        }
      }
    }

    console.log("\n==========================================");
    console.log("ZAYLO WORKER FINISHED");
    console.log("Total Processed:", totalProcessedToday);
    console.log("==========================================");

  } catch (err) {
    console.error("FATAL WORKER ERROR:", err);

    process.exitCode = 1;

  } finally {
    await client.close();

    console.log("MongoDB Disconnected");
  }
}

// ==================================================
// 15. GRACEFUL SHUTDOWN
// ==================================================

process.on("SIGINT", () => {
  console.log("\nStopping worker safely...");
  isShuttingDown = true;
});

process.on("SIGTERM", () => {
  console.log("\nTermination signal received...");
  isShuttingDown = true;
});

// ==================================================
// 16. START
// ==================================================

startWorker().catch((err) => {
  console.error("Worker startup failed:", err.message);
  process.exitCode = 1;
});

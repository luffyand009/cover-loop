require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const { MongoClient } = require("mongodb");

// ==========================================
// 1. ZAYLO LOAN & MONGODB CONFIGURATION
// ==========================================
const MONGO_URI =
  process.env.MONGO_URI_COVER || process.env.MONGO_URI || "";
const DB_NAME = process.env.DB_NAME || "coverloop";
const LEAD_COLLECTION = process.env.LEAD_COLLECTION || "keshvadb";
const RESPONSE_COLLECTION =
  process.env.ZAYLO_RESPONSE_COLLECTION || "zaylo_responses";

const PINCODE_EXCEL_PATH =
  process.env.PINCODE_EXCEL_PATH || path.join(__dirname, "zaylo.xlsx");
const PINCODE_SHEET_NAME = process.env.PINCODE_SHEET_NAME || "";
const PINCODE_COLUMN_NAME = process.env.PINCODE_COLUMN_NAME || "pincode";

const MIN_AGE = Number(process.env.ZAYLO_MIN_AGE || 22);
const MAX_AGE = Number(process.env.ZAYLO_MAX_AGE || 55);
const MIN_SALARY = Number(process.env.ZAYLO_MIN_SALARY || 35000);
const STRICT_SALARIED_ONLY = true;

const BATCH_LIMIT = Number(process.env.BATCH_SIZE || 50);
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 60000);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 15000);
const DAILY_LIMIT = parseInt(
  process.argv[2] || process.env.DAILY_LIMIT || "1000",
  10
);

const CONFIG = {
  BRAND: "ZAYLO_LOAN",
  BASE_URL:
    process.env.ZAYLO_BASE_URL ||
    "https://backend.zayloloan.com/api/third-party/loan-aggregator",
  API_KEY: process.env.ZAYLO_API_KEY || "",
  ENCRYPTION_KEY: process.env.ZAYLO_ENCRYPTION_KEY || "",
  DEFAULT_CONSENT_IP: process.env.ZAYLO_DEFAULT_CONSENT_IP || "72.60.205.182",
  DELAY_BETWEEN_LEADS_MS: Number(process.env.DELAY_BETWEEN_LEADS_MS || 1500),
  LOG_FILE: process.env.ZAYLO_LOG_FILE || "./zaylo_loop_results.jsonl",
};

let isShuttingDown = false;
let allowedPincodeSet = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function validateEnvConfig() {
  const missing = [];
  if (!MONGO_URI) missing.push("MONGO_URI_COVER / MONGO_URI");
  if (!CONFIG.API_KEY) missing.push("ZAYLO_API_KEY");
  if (!CONFIG.ENCRYPTION_KEY) missing.push("ZAYLO_ENCRYPTION_KEY");

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables in .env: ${missing.join(", ")}`
    );
  }
}

// ==========================================
// 2. LOAD PINCODES FROM EXCEL / XLS
// ==========================================
function loadPincodesFromExcel() {
  const pincodes = new Set();
  try {
    const workbook = XLSX.readFile(PINCODE_EXCEL_PATH);
    const sheetName = PINCODE_SHEET_NAME || workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];

    if (sheet) {
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      const targetColLower = PINCODE_COLUMN_NAME.trim().toLowerCase();

      for (const row of rows) {
        let rawPin = "";
        for (const [key, val] of Object.entries(row)) {
          if (String(key).trim().toLowerCase() === targetColLower) {
            rawPin = val;
            break;
          }
        }
        if (!rawPin) rawPin = Object.values(row)[0];

        const cleaned = String(rawPin || "").replace(/\D/g, "").trim();
        if (/^\d{6}$/.test(cleaned)) {
          pincodes.add(cleaned);
        }
      }
    }

    if (pincodes.size > 0) {
      console.log(
        `📍 Loaded ${pincodes.size} pincodes from Excel: ${PINCODE_EXCEL_PATH}`
      );
      return pincodes;
    }
  } catch (err) {
    console.warn(
      `⚠️ Could not read Excel pincodes (${PINCODE_EXCEL_PATH}): ${err.message}`
    );
  }
  console.log("📍 No pincode filter active (ALL pincodes allowed).");
  return pincodes;
}

// ==========================================
// 3. AES-256-CBC ENCRYPTION & DECRYPTION
// ==========================================
const getDerivedKey = () =>
  crypto.createHash("sha256").update(CONFIG.ENCRYPTION_KEY, "utf8").digest();

function encryptPayload(payload) {
  const iv = crypto.randomBytes(16);
  const plaintext = JSON.stringify({
    ...payload,
    timestamp: Date.now(),
  });
  const cipher = crypto.createCipheriv("aes-256-cbc", getDerivedKey(), iv);
  const encryptedHex =
    cipher.update(plaintext, "utf8", "hex") + cipher.final("hex");
  return Buffer.from(`${iv.toString("hex")}:${encryptedHex}`).toString(
    "base64url"
  );
}

function decryptPayload(base64urlData) {
  const decoded = Buffer.from(base64urlData, "base64url").toString("utf8");
  const [ivHex, encHex] = decoded.split(":");
  if (!ivHex || !encHex) {
    throw new Error("Malformed encrypted wire format from server");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-cbc",
    getDerivedKey(),
    Buffer.from(ivHex, "hex")
  );
  const decryptedUtf8 =
    decipher.update(encHex, "hex", "utf8") + decipher.final("utf8");
  return JSON.parse(decryptedUtf8);
}

// ==========================================
// 4. API CALL HELPER
// ==========================================
async function postEncrypted(endpoint, payload) {
  const encryptedData = encryptPayload(payload);

  const response = await fetch(`${CONFIG.BASE_URL}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": CONFIG.API_KEY,
    },
    body: JSON.stringify({ data: encryptedData }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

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

// ==========================================
// 5. DATA NORMALIZATION, AGE & VALIDATION
// ==========================================
function parseDobDate(rawDob) {
  if (!rawDob) return null;
  if (rawDob instanceof Date && !Number.isNaN(rawDob.getTime())) return rawDob;

  const str = String(rawDob).trim();
  let match = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (match) {
    return new Date(
      Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    );
  }

  match = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (match) {
    return new Date(
      Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1]))
    );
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

function calculateAge(rawDob, refDate = new Date()) {
  const dob = parseDobDate(rawDob);
  if (!dob) return null;

  let age = refDate.getUTCFullYear() - dob.getUTCFullYear();
  const monthDiff = refDate.getUTCMonth() - dob.getUTCMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && refDate.getUTCDate() < dob.getUTCDate())
  ) {
    age--;
  }
  return age;
}

function extractFullName(raw) {
  const direct = String(raw.name || raw.fullName || raw.full_name || "").trim();
  if (direct) return direct;
  const first = String(raw.first_name || raw.firstName || "").trim();
  const last = String(raw.last_name || raw.lastName || "").trim();
  return [first, last].filter(Boolean).join(" ").trim();
}

function resolveEmploymentType(raw) {
  const empRaw = String(
    raw.employment_type || raw.employmentType || raw.employment || ""
  )
    .trim()
    .toUpperCase();

  if (!empRaw) return "MISSING";
  if (/^(SALARIED|SALARIAT|SAL)/.test(empRaw) || empRaw.includes("SALARIED")) {
    return "SALARIED";
  }
  return empRaw;
}

function normalizeAndValidateLead(raw) {
  const nameParts = extractFullName(raw).split(/\s+/).filter(Boolean);
  const first_name = String(
    raw.first_name || raw.firstName || nameParts[0] || ""
  ).trim();
  const last_name = String(
    raw.last_name ||
      raw.lastName ||
      (nameParts.length > 1 ? nameParts.slice(1).join(" ") : "Kumar")
  ).trim();

  const pan = String(raw.pan || raw.panNumber || raw.pan_number || "")
    .trim()
    .toUpperCase();
  const mobile = String(raw.mobile || raw.phone || raw.phoneNumber || "")
    .replace(/\D/g, "")
    .slice(-10);
  const personal_email = String(raw.personal_email || raw.email || "").trim();
  const rawDobValue = raw.dob || raw.dateOfBirth || raw.date_of_birth;
  const dob = formatDob(rawDobValue);
  const age = calculateAge(rawDobValue);

  const salary = Number(
    String(
      raw.salary ||
        raw.monthlyIncome ||
        raw.monthly_income ||
        raw.income ||
        "0"
    ).replace(/[^0-9.]/g, "")
  );

  const employment_type = resolveEmploymentType(raw);

  const modeRaw = String(
    raw.salary_mode || raw.salaryMode || "BANK"
  ).toUpperCase();
  const salary_mode = modeRaw === "CASH" ? "CASH" : "BANK";

  const pincode = String(raw.pincode || raw.pinCode || raw.pin || "")
    .replace(/\D/g, "")
    .slice(0, 6);

  if (!first_name || !last_name)
    return { valid: false, reason: "Missing first/last name" };
  if (STRICT_SALARIED_ONLY && employment_type !== "SALARIED")
    return {
      valid: false,
      reason: `Only SALARIED allowed (found: ${employment_type})`,
    };
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan))
    return { valid: false, reason: `Invalid PAN: ${pan}` };
  if (!/^[6-9]\d{9}$/.test(mobile))
    return { valid: false, reason: `Invalid Mobile: ${mobile}` };
  if (!personal_email.includes("@"))
    return { valid: false, reason: `Invalid Email: ${personal_email}` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob))
    return { valid: false, reason: `Invalid DOB: ${dob}` };
  if (age === null || age < MIN_AGE || age > MAX_AGE)
    return {
      valid: false,
      reason: `Age out of range (${MIN_AGE}-${MAX_AGE}): ${age}`,
    };
  if (!Number.isFinite(salary) || salary < MIN_SALARY)
    return { valid: false, reason: `Salary below ${MIN_SALARY}: ${salary}` };

  if (allowedPincodeSet.size > 0) {
    if (!/^\d{6}$/.test(pincode) || !allowedPincodeSet.has(pincode)) {
      return {
        valid: false,
        reason: `Unserviceable Pincode: ${pincode || "MISSING"}`,
      };
    }
  }

  const cleanPayload = {
    first_name,
    last_name,
    pan,
    mobile,
    consent: true,
    consent_ip: raw.consent_ip || raw.ipAddress || CONFIG.DEFAULT_CONSENT_IP,
    consent_timestamp: raw.consent_timestamp
      ? Number(raw.consent_timestamp)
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

  return { valid: true, payload: cleanPayload };
}

function buildPendingQuery() {
  const conditions = [
    { "lenders.zaylo.processed": { $ne: true } },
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
    {
      $or: [
        { employment_type: /^salar/i },
        { employmentType: /^salar/i },
        { employment: /^salar/i },
      ],
    },
  ];

  if (allowedPincodeSet.size > 0) {
    const pinArray = Array.from(allowedPincodeSet);
    const pinNumericArray = pinArray.map(Number).filter((n) => !Number.isNaN(n));
    const allPins = [...pinArray, ...pinNumericArray];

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

// ==========================================
// 6. SINGLE LEAD 3-STEP PIPELINE
// ==========================================
async function processSingleLead(rawLead) {
  const validation = normalizeAndValidateLead(rawLead);
  if (!validation.valid) {
    return {
      mobile: rawLead.mobile || rawLead.phone || "",
      pan: rawLead.pan || rawLead.pancard || "",
      stage: "VALIDATION_FAILED",
      success: false,
      reason: validation.reason,
    };
  }

  const leadData = validation.payload;

  const createRes = await postEncrypted("/create-lead", leadData);

  if (createRes.httpStatus === 401 || createRes.httpStatus === 403) {
    throw new Error(
      `CRITICAL_AUTH_ERROR (${createRes.httpStatus}): ${JSON.stringify(
        createRes.body
      )}`
    );
  }

  if (!createRes.ok || !createRes.body?.success || !createRes.body?.unique_id) {
    return {
      mobile: leadData.mobile,
      pan: leadData.pan,
      stage: "CREATE_LEAD_FAILED",
      success: false,
      httpStatus: createRes.httpStatus,
      response: createRes.body,
    };
  }

  const unique_id = createRes.body.unique_id;
  const leadStatus = createRes.body.status;

  const offerRes = await postEncrypted("/offer", { unique_id });

  if (!offerRes.ok || !offerRes.body?.success) {
    return {
      mobile: leadData.mobile,
      pan: leadData.pan,
      unique_id,
      leadStatus,
      stage: "OFFER_API_FAILED",
      success: false,
      httpStatus: offerRes.httpStatus,
      response: offerRes.body,
    };
  }

  if (!offerRes.body.eligible) {
    return {
      mobile: leadData.mobile,
      pan: leadData.pan,
      unique_id,
      leadStatus,
      stage: "OFFER_REJECTED",
      success: true,
      eligible: false,
      eligibleAmount: 0,
      reason: offerRes.body.message || "Not eligible",
    };
  }

  const eligibleAmount = offerRes.body.eligibleAmount;

  const ssoRes = await postEncrypted("/sso-login", { unique_id });

  if (!ssoRes.ok || !ssoRes.body?.success || !ssoRes.body?.redirectUrl) {
    return {
      mobile: leadData.mobile,
      pan: leadData.pan,
      unique_id,
      leadStatus,
      eligible: true,
      eligibleAmount,
      stage: "SSO_LOGIN_FAILED",
      success: false,
      httpStatus: ssoRes.httpStatus,
      response: ssoRes.body,
    };
  }

  return {
    mobile: leadData.mobile,
    pan: leadData.pan,
    unique_id,
    leadStatus,
    stage: "COMPLETED",
    success: true,
    eligible: true,
    eligibleAmount,
    redirectUrl: ssoRes.body.redirectUrl,
    ssoIssuedAt: new Date().toISOString(),
  };
}

// ==========================================
// 7. MONGODB BATCH WORKER LOOP
// ==========================================
async function start() {
  validateEnvConfig();
  allowedPincodeSet = loadPincodesFromExcel();

  console.log("====================================================");
  console.log("🚀 Zaylo Worker Started (STRICT SALARIED ONLY)");
  console.log(
    `🎯 Quota: ${DAILY_LIMIT} | Age: ${MIN_AGE}-${MAX_AGE} | Salary >= ₹${MIN_SALARY}`
  );
  console.log(
    `📂 DB: ${DB_NAME} | Leads: ${LEAD_COLLECTION} | Responses: ${RESPONSE_COLLECTION}`
  );
  console.log("====================================================\n");

  const client = new MongoClient(MONGO_URI);
  let totalProcessed = 0;
  const stats = { total: 0, completed: 0, rejected: 0, failed: 0 };

  try {
    await client.connect();
    console.log("✅ Connected to MongoDB.\n");

    const db = client.db(DB_NAME);
    const leadsCollection = db.collection(LEAD_COLLECTION);
    const responseCollection = db.collection(RESPONSE_COLLECTION);

    await leadsCollection.createIndex({
      "lenders.zaylo.processed": 1,
      createdAt: -1,
    });
    await responseCollection.createIndex({ userId: 1, createdAt: -1 });

    const query = buildPendingQuery();

    while (!isShuttingDown && totalProcessed < DAILY_LIMIT) {
      const remaining = DAILY_LIMIT - totalProcessed;
      const limit = Math.min(BATCH_LIMIT, remaining);

      const leadsList = await leadsCollection
        .find(query)
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();

      if (!leadsList || leadsList.length === 0) {
        console.log(
          `[${new Date().toISOString()}] No pending salaried leads found. Waiting ${
            POLL_INTERVAL_MS / 1000
          }s...`
        );
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      for (let i = 0; i < leadsList.length; i++) {
        if (isShuttingDown || totalProcessed >= DAILY_LIMIT) break;

        const lead = leadsList[i];
        const nameLog = extractFullName(lead) || "N/A";
        const mobileLog = lead.mobile || lead.phone || "N/A";

        console.log(
          `\n[${i + 1}/${leadsList.length}] ID: ${lead._id} | Name: ${nameLog} | Mobile: ${mobileLog}`
        );

        try {
          const result = await processSingleLead(lead);
          const now = new Date();
          stats.total++;
          totalProcessed++;

          if (result.stage === "COMPLETED") stats.completed++;
          else if (result.stage === "OFFER_REJECTED") stats.rejected++;
          else stats.failed++;

          console.log("Result:", JSON.stringify(result));

          fs.appendFileSync(
            CONFIG.LOG_FILE,
            JSON.stringify({
              timestamp: now.toISOString(),
              name: nameLog,
              ...result,
            }) + "\n"
          );

          await leadsCollection.updateOne(
            { _id: lead._id },
            {
              $set: {
                "lenders.zaylo": {
                  processed: true,
                  processedAt: now,
                  ...result,
                },
              },
            }
          );

          await responseCollection.insertOne({
            userId: lead._id,
            name: nameLog,
            mobile: mobileLog,
            brand: CONFIG.BRAND,
            status: result.stage,
            success: result.success,
            result,
            createdAt: now,
          });
        } catch (err) {
          console.error("Error:", err.message);
          if (err.message.startsWith("CRITICAL_AUTH_ERROR")) {
            console.error(
              "Stopping loop immediately due to 401/403 Auth/IP issue."
            );
            break;
          }
          stats.failed++;
        }

        if (!isShuttingDown && totalProcessed < DAILY_LIMIT) {
          await sleep(CONFIG.DELAY_BETWEEN_LEADS_MS);
        }
      }
    }

    console.log("\n=== ZAYLO LOOP SUMMARY ===", stats);
  } catch (err) {
    console.error("Fatal Error:", err);
    process.exitCode = 1;
  } finally {
    await client.close();
    console.log("🔌 Disconnected from MongoDB.");
    process.exit(process.exitCode || 0);
  }
}

process.on("SIGINT", () => {
  isShuttingDown = true;
});

process.on("SIGTERM", () => {
  isShuttingDown = true;
});

start();
require('dotenv').config();
const fs = require('fs');
const { MongoClient } = require('mongodb');
const axios = require('axios');
const http = require('http');
const https = require('https');
const path = require('path');
const XLSX = require('xlsx');

// ==========================================
// 1. CONFIGURATION & CONSTANTS (V4.1 PROD + STRICT PINCODE)
// ==========================================
const MONGO_URI =
  process.env.MONGO_URI_COVER ||
  process.env.MONGO_URI ||
  'mongodb://localhost:27017';
const DB_NAME = process.env.DB_NAME || 'coverloop';
const LEAD_COLLECTION = process.env.LEAD_COLLECTION || 'keshvadb';
const RESPONSE_COLLECTION =
  process.env.MONEYBRO_RESPONSE_COLLECTION || 'moneybro_responses';

// Excel / XLS / CSV Pincode File Config
const PINCODE_EXCEL_PATH = process.env.PINCODE_EXCEL_PATH || '';
const PINCODE_SHEET_NAME = process.env.PINCODE_SHEET_NAME || '';
const PINCODE_COLUMN_NAME = process.env.PINCODE_COLUMN_NAME || 'pincode';
// True by default: stops worker if Excel file is missing/empty so unfiltered leads aren't pushed accidentally
const REQUIRE_PINCODE_FILE = process.env.REQUIRE_PINCODE_FILE !== 'false';

// Fallback Pincode List (used only if Excel is missing & REQUIRE_PINCODE_FILE=false)
const ALLOWED_PINCODES = [
  // '110001',
  // '831004',
];

// Eligibility Filters
const MIN_INCOME = Number(process.env.MIN_INCOME || 20000);
const MIN_AGE = Number(process.env.MIN_AGE || 21);
const MAX_AGE = Number(process.env.MAX_AGE || 55);

const CONFIG = {
  baseUrl: process.env.MONEYBRO_BASE_URL || 'https://web.moneybro.in/cloudbankin/api/v1',
  tenantId: process.env.MONEYBRO_TENANT_ID || 'default',
  platform: process.env.MONEYBRO_PLATFORM || 'API',
  username: process.env.MONEYBRO_USERNAME || 'CoverMantra',
  password: process.env.MONEYBRO_PASSWORD || 'o]34oA:xU@a@Pv42',
  formName: process.env.MONEYBRO_FORM_NAME || 'JMJ Short Term Loan (Single Repayment) - New',

  entityId: Number(process.env.MONEYBRO_ENTITY_ID || 151),
  officeId: Number(process.env.MONEYBRO_OFFICE_ID || 1),
  leadSourceId: Number(process.env.MONEYBRO_LEAD_SOURCE_ID || 569035),
  referralCode: process.env.MONEYBRO_REFERRAL_CODE || 'Covermantra_50',
  utmOnboardingUrl:
    process.env.MONEYBRO_ONBOARDING_URL ||
    'https://web.moneybro.in/onboard/?referral_code=Covermantra_50#/login/borrower',

  concurrency: Number(process.env.CONCURRENCY || 2),
  batchSize: Number(process.env.BATCH_SIZE || 100),
  delayMs: Number(process.env.DELAY_MS || 2000),
  idleWaitMs: Number(process.env.IDLE_WAIT_MS || 15000),
  dailyLimit: parseInt(process.argv[2] || process.env.DAILY_LIMIT || '1000', 10),
};

// ==========================================
// 2. CLIENT & AUTH STATE (WITH MUTEX LOCK)
// ==========================================
let authToken = null;
let loginPromise = null;
let cachedFormMeta = null;
let useReferralCode = Boolean(CONFIG.referralCode);
let isShuttingDown = false;
let allowedPincodeSet = new Set();
let resolvedPincodePath = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const apiClient = axios.create({
  baseURL: CONFIG.baseUrl,
  headers: {
    'Content-Type': 'application/json',
    'cloudbankin-tenantid': CONFIG.tenantId,
    'x-platform': CONFIG.platform,
  },
  timeout: 30000,
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 20 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 20 }),
});

function resolvePincodeFilePath() {
  const candidates = [
    PINCODE_EXCEL_PATH,
    path.join(__dirname, 'xlsx', 'moneybro.xlsx'),
    path.join(__dirname, 'xlsx', 'moneybro.xls'),
    path.join(__dirname, 'xlsx', 'moneybro.csv'),
    path.join(__dirname, 'moneybro.xlsx'),
    path.join(__dirname, 'moneybro.xls'),
    path.join(__dirname, 'moneybro.csv'),
    path.join(process.cwd(), 'xlsx', 'moneybro.xlsx'),
    path.join(process.cwd(), 'moneybro.xlsx'),
  ].filter(Boolean);

  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  }
  return candidates[0];
}

function loadPincodesFromExcel() {
  const pincodes = new Set();
  resolvedPincodePath = resolvePincodeFilePath();

  try {
    if (!fs.existsSync(resolvedPincodePath)) {
      throw new Error(`File not found at ${resolvedPincodePath}`);
    }

    const workbook = XLSX.readFile(resolvedPincodePath);
    const sheetName = PINCODE_SHEET_NAME || workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];

    if (sheet) {
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      const targetColLower = PINCODE_COLUMN_NAME.trim().toLowerCase();

      for (const row of rows) {
        let rawPin = '';

        // Exact or case-insensitive column match
        for (const [key, val] of Object.entries(row)) {
          if (String(key).trim().toLowerCase() === targetColLower) {
            rawPin = val;
            break;
          }
        }

        // Fallback to first column value if header name doesn't match
        if (rawPin === '' || rawPin === null || rawPin === undefined) {
          rawPin = Object.values(row)[0];
        }

        const cleaned = String(rawPin || '').replace(/\D/g, '').trim();
        if (/^\d{6}$/.test(cleaned)) {
          pincodes.add(cleaned);
        }
      }
    }

    if (pincodes.size > 0) {
      console.log(`📍 Loaded ${pincodes.size} pincodes from: ${resolvedPincodePath}`);
      return pincodes;
    }

    throw new Error(`No valid 6-digit pincodes found inside ${resolvedPincodePath}`);
  } catch (err) {
    console.warn(`⚠️ Pincode File Warning: ${err.message}`);
  }

  for (const p of ALLOWED_PINCODES) {
    const cleaned = String(p).replace(/\D/g, '').trim();
    if (/^\d{6}$/.test(cleaned)) {
      pincodes.add(cleaned);
    }
  }

  if (pincodes.size > 0) {
    console.log(`📍 Using ${pincodes.size} fallback pincodes from ALLOWED_PINCODES.`);
    return pincodes;
  }

  if (REQUIRE_PINCODE_FILE) {
    throw new Error(
      `[ABORTED] Pincode file missing or empty (${resolvedPincodePath}). Upload moneybro.xlsx to ${path.join(__dirname, 'xlsx')} or set REQUIRE_PINCODE_FILE=false in .env to run without pincode filtering.`
    );
  }

  console.log('📍 No pincode filter active (ALL pincodes allowed).');
  return pincodes;
}

function parseDobDate(dobStr) {
  if (!dobStr) return null;
  const clean = String(dobStr).trim();

  let match = clean.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (match) {
    return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  }

  match = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (match) {
    return new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])));
  }

  const parsed = new Date(clean);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Missing DOB falls back to 1995-01-01
function formatDate(dobStr) {
  const dt = parseDobDate(dobStr);
  if (!dt) return '1995-01-01';
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function calculateAge(dobStr, refDate = new Date()) {
  const dob = parseDobDate(dobStr);
  if (!dob) return null;

  let age = refDate.getUTCFullYear() - dob.getUTCFullYear();
  const monthDiff = refDate.getUTCMonth() - dob.getUTCMonth();
  if (monthDiff < 0 || (monthDiff === 0 && refDate.getUTCDate() < dob.getUTCDate())) {
    age--;
  }
  return age;
}

function parseIncome(rawIncome) {
  const numeric = Number(String(rawIncome ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(numeric) ? Math.round(numeric) : 0;
}

// Allows missing DOB (uses 1995-01-01 fallback), rejects only if DOB exists & is outside 21-55
function getIneligibilityReason(doc) {
  const emp = String(doc.employment || '').trim().toLowerCase();
  if (emp !== 'salaried') return `Ineligible employment: ${doc.employment || 'blank'}`;

  const income = parseIncome(doc.income);
  if (income < MIN_INCOME) return `Ineligible income: ${income} < ${MIN_INCOME}`;

  const age = calculateAge(doc.dob);
  if (age !== null && (age < MIN_AGE || age > MAX_AGE)) {
    return `Ineligible age: ${age} (allowed ${MIN_AGE}-${MAX_AGE})`;
  }

  if (allowedPincodeSet.size > 0) {
    const pin = String(doc.pincode || '').replace(/\D/g, '').trim();
    if (!allowedPincodeSet.has(pin)) {
      return `Ineligible pincode: ${pin || 'blank'}`;
    }
  }

  return null;
}

function buildPendingQuery() {
  const conditions = [
    {
      $or: [
        { moneybroStatus: { $exists: false } },
        { moneybroStatus: null },
        { moneybroStatus: 'PENDING' },
      ],
    },
    {
      employment: { $regex: /^salaried$/i },
    },
    {
      $expr: {
        $gte: [
          {
            $convert: {
              input: {
                $replaceAll: {
                  input: { $toString: { $ifNull: ['$income', '0'] } },
                  find: ',',
                  replacement: '',
                },
              },
              to: 'double',
              onError: 0,
              onNull: 0,
            },
          },
          MIN_INCOME,
        ],
      },
    },
  ];

  // Matches both string ("110001") and numeric (110001) pincode values in MongoDB
  if (allowedPincodeSet.size > 0) {
    const strPins = Array.from(allowedPincodeSet);
    const numPins = strPins.map((p) => Number(p));
    conditions.push({
      pincode: { $in: [...strPins, ...numPins] },
    });
  }

  return { $and: conditions };
}

// Mutex-protected login so parallel workers never invalidate each other's tokens
async function login(forceRefresh = false) {
  if (authToken && !forceRefresh) return authToken;
  if (loginPromise) return loginPromise;

  loginPromise = (async () => {
    const res = await apiClient.post(
      '/authentication/login',
      {
        username: CONFIG.username,
        password: CONFIG.password,
        recaptcha_token: '',
      },
      {
        headers: { Authorization: undefined },
      }
    );

    const data = res.data || {};
    if (!data.authenticated || !data.base64EncodedAuthenticationKey) {
      throw new Error(`Authentication rejected: ${JSON.stringify(data)}`);
    }

    authToken = data.base64EncodedAuthenticationKey;
    console.log(`[AUTH] Logged in (userId: ${data.userId}, staffId: ${data.staffId})`);
    return authToken;
  })().finally(() => {
    loginPromise = null;
  });

  return loginPromise;
}

async function apiRequest(config, retry = true) {
  const tokenUsed = await login(false);

  try {
    return await apiClient.request({
      ...config,
      headers: {
        ...(config.headers || {}),
        Authorization: `Basic ${tokenUsed}`,
      },
    });
  } catch (err) {
    if (err.response?.status === 401 && retry) {
      console.warn('[AUTH] Token expired (401). Refreshing token...');
      if (authToken === tokenUsed) {
        await login(true);
      } else {
        await login(false);
      }
      return apiRequest(config, false);
    }
    throw err;
  }
}

async function getFormMetadata() {
  if (cachedFormMeta) return cachedFormMeta;

  const res = await apiRequest({
    method: 'GET',
    url: '/entityprefill/datamodel/prepopulate/template',
    params: { type: 'form', name: CONFIG.formName },
  });

  const tpl = res.data || {};
  if (!tpl.id || !Array.isArray(tpl.fieldsTemplateDataList)) {
    throw new Error(`Invalid template response for "${CONFIG.formName}"`);
  }

  const fieldMap = {};
  const dropdownLookup = {};

  for (const field of tpl.fieldsTemplateDataList) {
    const groupKey = `${field.groupDisplayName}::${field.columnName}`.toLowerCase();
    fieldMap[groupKey] = field.id;
    fieldMap[field.columnName.toLowerCase()] = field.id;

    if (field.type === 'dropdown' && Array.isArray(field.columnValues)) {
      dropdownLookup[field.id] = field.columnValues;
    }
  }

  cachedFormMeta = { formId: tpl.id, fieldMap, dropdownLookup };
  console.log(`[TEMPLATE] Loaded "${tpl.name}" (sourceId: ${tpl.id}, fields: ${tpl.fieldsTemplateDataList.length})`);
  return cachedFormMeta;
}

// ==========================================
// 3. DEDUPE & SAVE LEAD
// ==========================================
async function checkDedupe(mobile, email, pan) {
  const validPan = /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan) ? pan : null;
  const res = await apiRequest({
    method: 'POST',
    url: '/los/dedupe/lead',
    data: {
      mobileNumber: mobile,
      email,
      identifiers: validPan ? [{ identifierType: 17, identifierValue: validPan }] : [],
    },
  });
  return res.data;
}

function resolveDropdownId(dropdownLookup, fieldId, rawValue, parentRefId = null) {
  const options = dropdownLookup[fieldId] || [];
  if (!rawValue || !fieldId) return null;

  const target = String(rawValue).trim().toLowerCase();
  const match = options.find((opt) => {
    const valMatch = String(opt.value).trim().toLowerCase() === target;
    return parentRefId ? valMatch && opt.referenceId === parentRefId : valMatch;
  });

  return match ? String(match.id) : null;
}

function resolveSalaryBandId(dropdownLookup, fieldId, incomeNum) {
  if (!fieldId || !incomeNum) return null;
  let label = 'Upto 15000';
  if (incomeNum > 100000) label = 'Above 100000';
  else if (incomeNum > 50000) label = '50000 - 100000';
  else if (incomeNum > 30000) label = '30000 - 50000';
  else if (incomeNum >= 15000) label = '15000 - 30000';

  return resolveDropdownId(dropdownLookup, fieldId, label);
}

async function saveLead(lead, mobile, email, pan) {
  const { formId, fieldMap, dropdownLookup } = await getFormMetadata();

  const rawName = String(lead.firstName || lead.name || '').trim();
  const nameParts = rawName.split(/\s+/).filter(Boolean);
  const firstName = (nameParts[0] || '').slice(0, 80);
  const lastName = (
    String(lead.last_name || lead.lastName || '').trim() ||
    nameParts.slice(1).join(' ') ||
    'Kumar'
  ).slice(0, 80);

  const incomeNum = parseIncome(lead.income);
  const dobFormatted = formatDate(lead.dob);

  const fields = [];
  const pushField = (id, val, maxLen = 150) => {
    if (id && val !== undefined && val !== null && String(val).trim() !== '') {
      fields.push({ id, value: String(val).trim().slice(0, maxLen) });
    }
  };

  // Core Mandatory Fields + PAN (Prod IDs: 2106, 2107, 2109, 2110, 2115)
  if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
    pushField(fieldMap['enter your pan number'], pan, 10);
  }
  pushField(fieldMap['first name'], firstName, 80);
  pushField(fieldMap['last name'], lastName, 80);
  pushField(fieldMap['phone number'], mobile, 10);
  pushField(fieldMap['email address'], email, 120);

  // Optional Personal & Address Fields (Trimmed to prevent HTTP 500)
  pushField(fieldMap['date of birth'], dobFormatted, 20);
  pushField(fieldMap['permanent address::address line 1'], lead.address, 150);
  pushField(fieldMap['permanent address::city'], lead.city, 80);

  // Form 11 Income & Employment Fields
  const salaryBandFieldId = fieldMap['income details::salary amount (monthly)'];
  const salaryDetailsFieldId = fieldMap['income details::salary details'];
  const monthlySalaryIntFieldId = fieldMap['employment details::salary (monthly)'];

  pushField(salaryBandFieldId, resolveSalaryBandId(dropdownLookup, salaryBandFieldId, incomeNum), 30);
  pushField(
    salaryDetailsFieldId,
    resolveDropdownId(dropdownLookup, salaryDetailsFieldId, 'Salary in bank a/c'),
    30
  );
  if (incomeNum > 0) {
    pushField(monthlySalaryIntFieldId, String(incomeNum), 20);
  }

  // Dependent Dropdowns: State -> District -> Pincode
  const stateFieldId = fieldMap['customer details::state'];
  const districtFieldId = fieldMap['customer details::district'];
  const pincodeFieldId = fieldMap['customer details::pincode'];

  const stateId = resolveDropdownId(dropdownLookup, stateFieldId, lead.state);
  const districtId = resolveDropdownId(
    dropdownLookup,
    districtFieldId,
    lead.district || lead.city,
    stateId ? Number(stateId) : null
  );
  const pincodeId = resolveDropdownId(
    dropdownLookup,
    pincodeFieldId,
    String(lead.pincode || '').trim(),
    districtId ? Number(districtId) : null
  );

  pushField(stateFieldId, stateId, 20);
  pushField(districtFieldId, districtId, 20);
  pushField(pincodeFieldId, pincodeId, 20);

  const payload = {
    sourceId: formId,
    sourceType: 200,
    entityType: 600,
    entityId: CONFIG.entityId,
    officeId: CONFIG.officeId,
    leadSourceId: CONFIG.leadSourceId,
    referenceId: mobile,
    ...(useReferralCode && CONFIG.referralCode ? { referralCode: CONFIG.referralCode } : {}),
    fields,
  };

  try {
    const res = await apiRequest({
      method: 'POST',
      url: '/entityprefill/datamodel/prepopulate',
      data: payload,
    });
    return {
      recordId: Number(res.data),
      rawResponse: res.data,
      payload,
    };
  } catch (err) {
    const status = err.response?.status;
    const errData = err.response?.data;
    const errMsg = typeof errData === 'string' ? errData : JSON.stringify(errData || err.message);

    if (status === 400 && errMsg.includes('Invalid referral code') && useReferralCode) {
      console.warn(`[SAVE] referralCode "${CONFIG.referralCode}" rejected by Prod. Disabling for this run & retrying ${mobile}...`);
      useReferralCode = false;
      return saveLead(lead, mobile, email, pan);
    }

    const saveError = new Error(`Save failed (${status || 'ERR'}): ${errMsg}`);
    saveError.apiResponse = errData || err.message;
    saveError.status = status;
    saveError.retryAfter = err.response?.headers?.['retry-after'];
    throw saveError;
  }
}

async function processSingleLead(doc) {
  const mobile = String(doc.mobile || doc.phone || '').replace(/\D/g, '').slice(-10);
  const pan = String(doc.pan || '').trim().toUpperCase();
  const firstName = String(doc.firstName || doc.name || '').trim().split(/\s+/)[0] || '';

  // Unique mobile-based email fallback if email is missing/invalid (prevents Prod Dedupe emailMatch collisions)
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const rawEmail = String(doc.email || '').trim().toLowerCase();
  const email = emailRegex.test(rawEmail) ? rawEmail : `${mobile}@covermantra.in`;

  if (mobile.length !== 10 || !firstName) {
    const reason = `Invalid data before API: mobile=${mobile || 'blank'}, name=${firstName || 'blank'}`;
    const now = new Date();
    return {
      status: 'INVALID_DATA',
      mobile: mobile || 'UNKNOWN',
      error: reason,
      leadUpdate: {
        updateOne: {
          filter: { _id: doc._id },
          update: {
            $set: {
              moneybroStatus: 'INVALID_DATA',
              moneybroError: reason,
              moneybroSyncedAt: now,
            },
          },
        },
      },
      logDoc: {
        userId: doc._id,
        mobile: mobile || 'UNKNOWN',
        pan,
        status: 'INVALID_DATA',
        error: reason,
        response: null,
        createdAt: now,
      },
    };
  }

  while (!isShuttingDown) {
    try {
      const dedupe = await checkDedupe(mobile, email, pan);
      const now = new Date();

      if (dedupe?.matched) {
        const errorMsg = `Dedupe matched: ${JSON.stringify(dedupe.matches)}`;
        return {
          status: 'DUPLICATE',
          mobile,
          leadUpdate: {
            updateOne: {
              filter: { _id: doc._id },
              update: {
                $set: {
                  moneybroStatus: 'DUPLICATE',
                  moneybroError: errorMsg,
                  moneybroSyncedAt: now,
                },
              },
            },
          },
          logDoc: {
            userId: doc._id,
            mobile,
            pan,
            status: 'DUPLICATE',
            error: errorMsg,
            response: dedupe,
            createdAt: now,
          },
        };
      }

      const { recordId, rawResponse, payload } = await saveLead(doc, mobile, email, pan);
      const syncedAt = new Date();

      return {
        status: 'PUSHED',
        mobile,
        recordId,
        leadUpdate: {
          updateOne: {
            filter: { _id: doc._id },
            update: {
              $set: {
                moneybroStatus: 'PUSHED',
                moneybroRecordId: recordId,
                moneybroOnboardingUrl: CONFIG.utmOnboardingUrl,
                moneybroError: null,
                moneybroSyncedAt: syncedAt,
              },
            },
          },
        },
        logDoc: {
          userId: doc._id,
          mobile,
          pan,
          recordId,
          onboardingUrl: CONFIG.utmOnboardingUrl,
          status: 'SUCCESS',
          requestPayload: payload,
          response: rawResponse,
          createdAt: syncedAt,
        },
      };
    } catch (err) {
      const status = err.status || err.response?.status;
      if (status === 429 || status === 503) {
        const retryAfter = parseInt(err.retryAfter || err.response?.headers?.['retry-after'] || '10', 10);
        console.warn(`⚠️ Rate Limit / Server Busy (${status}) on ${mobile}. Backing off for ${retryAfter}s...`);
        await sleep(retryAfter * 1000);
        continue;
      }

      const isDuplicate = String(err.message || '').toLowerCase().includes('already exists');
      const failStatus = isDuplicate ? 'DUPLICATE' : 'FAILED';
      const failedAt = new Date();

      return {
        status: failStatus,
        mobile,
        error: err.message,
        leadUpdate: {
          updateOne: {
            filter: { _id: doc._id },
            update: {
              $set: {
                moneybroStatus: failStatus,
                moneybroError: err.message,
                moneybroSyncedAt: failedAt,
              },
            },
          },
        },
        logDoc: {
          userId: doc._id,
          mobile,
          pan,
          status: failStatus,
          error: err.message,
          response: err.apiResponse || err.response?.data || null,
          createdAt: failedAt,
        },
      };
    }
  }
  return null;
}

// ==========================================
// 4. MAIN WORKER LOOP
// ==========================================
async function startWorker() {
  const client = new MongoClient(MONGO_URI);
  let totalProcessedToday = 0;

  try {
    allowedPincodeSet = loadPincodesFromExcel();

    console.log('====================================================');
    console.log('🚀 MoneyBro Lead Sync Worker Initiated (V4.1 Prod + Pincode)');
    console.log(`🎯 Today's Quota: ${CONFIG.dailyLimit} leads | Concurrency: ${CONFIG.concurrency}x | Delay: ${CONFIG.delayMs}ms`);
    console.log(`💼 Filter: Salaried | Income >= ${MIN_INCOME} | Age ${MIN_AGE}-${MAX_AGE} (Missing DOB -> 1995-01-01)`);
    console.log(`📄 Pincode File: ${resolvedPincodePath} (${allowedPincodeSet.size} active pincodes)`);
    console.log(`📂 Database: ${DB_NAME} | Leads: ${LEAD_COLLECTION} | Logs: ${RESPONSE_COLLECTION}`);
    console.log('====================================================\n');

    await client.connect();
    console.log('✅ Connected to MongoDB.\n');

    const db = client.db(DB_NAME);
    const leadsCollection = db.collection(LEAD_COLLECTION);
    const responseCollection = db.collection(RESPONSE_COLLECTION);

    await leadsCollection.createIndex({ moneybroStatus: 1, createdAt: 1 });
    await responseCollection.createIndex({ userId: 1, createdAt: -1 });

    await login();
    await getFormMetadata();

    const query = buildPendingQuery();

    while (!isShuttingDown && totalProcessedToday < CONFIG.dailyLimit) {
      const remaining = CONFIG.dailyLimit - totalProcessedToday;
      const fetchLimit = Math.min(CONFIG.batchSize * 2, remaining * 2);

      const candidateLeads = await leadsCollection
        .find(query)
        .sort({ createdAt: 1 })
        .limit(fetchLimit)
        .toArray();

      if (!candidateLeads || candidateLeads.length === 0) {
        console.log(`[LOOP] Koi pending lead nahi bachi. ${CONFIG.idleWaitMs / 1000}s baad check karega...`);
        await sleep(CONFIG.idleWaitMs);
        continue;
      }

      const eligibleLeads = [];
      const ineligibleUpdates = [];
      const now = new Date();

      for (const doc of candidateLeads) {
        const reason = getIneligibilityReason(doc);
        if (reason) {
          ineligibleUpdates.push({
            updateOne: {
              filter: { _id: doc._id },
              update: {
                $set: {
                  moneybroStatus: 'SKIPPED_INELIGIBLE',
                  moneybroError: reason,
                  moneybroSyncedAt: now,
                },
              },
            },
          });
        } else if (eligibleLeads.length < remaining) {
          eligibleLeads.push(doc);
        }
      }

      if (ineligibleUpdates.length > 0) {
        await leadsCollection.bulkWrite(ineligibleUpdates, { ordered: false });
        console.log(`[FILTER] Marked ${ineligibleUpdates.length} leads as SKIPPED_INELIGIBLE.`);
      }

      if (eligibleLeads.length === 0) {
        continue;
      }

      for (let i = 0; i < eligibleLeads.length; i += CONFIG.concurrency) {
        if (isShuttingDown || totalProcessedToday >= CONFIG.dailyLimit) break;

        const chunk = eligibleLeads.slice(i, i + CONFIG.concurrency);
        const results = (await Promise.all(chunk.map((doc) => processSingleLead(doc)))).filter(Boolean);

        if (results.length > 0) {
          await Promise.all([
            leadsCollection.bulkWrite(results.map((r) => r.leadUpdate), { ordered: false }),
            responseCollection.insertMany(results.map((r) => r.logDoc), { ordered: false }),
          ]);

          for (const res of results) {
            totalProcessedToday++;
            if (res.status === 'PUSHED') {
              console.log(`[${totalProcessedToday}/${CONFIG.dailyLimit}] PUSHED: ${res.mobile} -> Record ID: ${res.recordId}`);
            } else if (res.status === 'DUPLICATE') {
              console.log(`[${totalProcessedToday}/${CONFIG.dailyLimit}] DUPLICATE: ${res.mobile}`);
            } else if (res.status === 'INVALID_DATA') {
              console.warn(`[${totalProcessedToday}/${CONFIG.dailyLimit}] INVALID_DATA (${res.mobile}): ${res.error}`);
            } else {
              console.error(`[${totalProcessedToday}/${CONFIG.dailyLimit}] FAILED (${res.mobile}): ${res.error}`);
            }
          }
        }

        if (!isShuttingDown && totalProcessedToday < CONFIG.dailyLimit && CONFIG.delayMs > 0) {
          await sleep(CONFIG.delayMs);
        }
      }
    }

    console.log(`\n🎉 Finished! Total ${totalProcessedToday} leads processed.`);
  } catch (err) {
    console.error('💥 Fatal Worker Error:', err.message || err);
    process.exitCode = 1;
  } finally {
    await client.close();
    console.log('🔌 Disconnected from MongoDB.');
    process.exit(process.exitCode || 0);
  }
}

process.on('SIGINT', () => {
  console.log('\n[PM2] SIGINT received. Finishing current chunk & shutting down...');
  isShuttingDown = true;
});

process.on('SIGTERM', () => {
  console.log('\n[PM2] SIGTERM received. Finishing current chunk & shutting down...');
  isShuttingDown = true;
});

startWorker();
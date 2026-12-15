const { MongoClient } = require("mongodb");
const axios = require("axios");
const http = require("http");
const https = require("https");
const path = require("path");
const XLSX = require("xlsx");
const crypto = require("crypto");
require("dotenv").config();

// --- CONFIGURATION ---
const MONGO_URI = process.env.MONGO_URI_COVER;

const DB_NAME = "coverloop";
const LEAD_COLLECTION = "payme4";
const RESPONSE_COLLECTION = "cashe_responses4";
const LENDER_NAME = "cashe";
const SAVE_ON_LEAD = true;

// --- ELIGIBILITY RULES ---
const REQUIRED_EMPLOYMENT_TYPE = "SALARIED";
const MIN_MONTHLY_INCOME = 25000;
const MIN_AGE = 21;
const MAX_AGE = 55;

// CASHe API URLs & Credentials
const BASE_URL = "https://partners.cashe.co.in";
const DUPLICATE_CHECK_URL = `${BASE_URL}/partner/checkDuplicateCustomerLead`;
const CREATE_CUSTOMER_URL = `${BASE_URL}/partner/create_customer`;

const PARTNER_NAME = "Covermantra_API";
const SECRET_KEY = process.env.CASHE_SECRET_KEY || "wEz\\b2/gOp5R%tD8";

const PINCODE_FILE_PATH = path.join(__dirname, "xlsx", "cashe.xlsx");

// --- SPEED & SAFETY TUNING ---
const CONCURRENCY_LIMIT = 4; // 4 parallel workers (6 ya 8 tab karein jab error na aaye)
const DELAY_MS = 300;        // Har lead ke baad chhota gap (API burst control ke liye)
const REQUEST_TIMEOUT = 25000;
const MAX_RETRIES = 2;

const axiosClient = axios.create({
  timeout: REQUEST_TIMEOUT,
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 20 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 20 }),
});

let currentActiveRequests = 0;
let totalFetched = 0;
let totalProcessed = 0;

function loadValidPincodes() {
  try {
    const workbook = XLSX.readFile(PINCODE_FILE_PATH);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    const data = XLSX.utils.sheet_to_json(worksheet);
    const pincodes = new Set();

    data.forEach((row) => {
      const pinKey = Object.keys(row).find(
        (key) => key.trim().toLowerCase() === "pincode" || key.trim().toLowerCase() === "pin"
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(level, message) {
  console.log(`${new Date().toISOString()} [${level}] ${message}`);
}

function generateCheckSum(payload, secretKey = SECRET_KEY) {
  const dataStr = typeof payload === "string" ? payload : JSON.stringify(payload);
  return crypto.createHmac("sha1", secretKey).update(dataStr).digest("base64");
}

function getHeaders(payload) {
  const checkSum = generateCheckSum(payload);
  return {
    "Content-Type": "application/json",
    "Check-Sum": checkSum,
  };
}

function parseName(fullName = "") {
  const parts = String(fullName || "User Kumar").trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] || "User";
  const lastName = parts.slice(1).join(" ") || "Kumar";
  return { firstName, lastName };
}

function parseDateSafe(dobStr) {
  if (!dobStr) return null;

  if (typeof dobStr === "string") {
    const ddmmyyyy = dobStr.trim().match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (ddmmyyyy) {
      const day = Number(ddmmyyyy[1]);
      const month = Number(ddmmyyyy[2]);
      const year = Number(ddmmyyyy[3]);
      const parsed = new Date(year, month - 1, day);
      if (
        !isNaN(parsed.getTime()) &&
        parsed.getFullYear() === year &&
        parsed.getMonth() === month - 1 &&
        parsed.getDate() === day
      ) {
        return parsed;
      }
    }
  }

  const date = new Date(dobStr);
  return isNaN(date.getTime()) ? null : date;
}

function calculateAgeFromDOB(dobStr, referenceDate = new Date()) {
  const dob = parseDateSafe(dobStr);
  if (!dob) return null;

  let age = referenceDate.getFullYear() - dob.getFullYear();
  const monthDiff = referenceDate.getMonth() - dob.getMonth();
  const dayDiff = referenceDate.getDate() - dob.getDate();

  if (monthDiff < 0 || (monthDiff === 0 && dayDiff < 0)) {
    age--;
  }
  return age;
}

function formatDOBCasheDDMMYYYY(dobStr) {
  const date = parseDateSafe(dobStr);
  if (!date) return "14-02-1989";
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

function parseMonthlyIncome(lead = {}) {
  const raw =
    lead.income ??
    lead.monthlyIncome ??
    lead.monthly_income ??
    lead.salary ??
    "";
  const numeric = Number(String(raw).replace(/[^0-9.]/g, ""));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : NaN;
}

function normalizeEmploymentType(lead = {}) {
  const raw = String(
    lead.employment ??
      lead.employmentType ??
      lead.employment_type ??
      lead.occupationType ??
      lead.occupation ??
      ""
  )
    .trim()
    .toUpperCase();

  if (raw.includes("SALARI")) return "Salaried";
  if (raw.includes("SELF")) return "Self-Employed";
  return raw;
}

function formatGenderShort(genderStr) {
  if (!genderStr) return "M";
  const cleanGender = String(genderStr).trim().toUpperCase();
  if (cleanGender.startsWith("F") || cleanGender.includes("FEMALE")) {
    return "F";
  }
  return "M";
}

function formatGenderCashe(genderStr) {
  if (!genderStr) return "M";
  const cleanGender = String(genderStr).trim().toUpperCase();
  if (cleanGender.startsWith("F") || cleanGender.includes("FEMALE")) {
    return "Female";
  }
  return "Male";
}

function extractValidAadhaar(item = {}) {
  const raw =
    item.aadhaar ??
    item.aadhar ??
    item.aadhaar_no ??
    item.aadhar_no ??
    item.aadhaarNumber ??
    "";
  const digitsOnly = String(raw).replace(/\D/g, "");
  return /^[2-9]\d{11}$/.test(digitsOnly) ? digitsOnly : null;
}

function evaluateSkip(lead) {
  const mobile = lead.phone || lead.mobile || lead.contact || "";
  const leadPincode = String(lead.pincode || "").trim();
  const empType = normalizeEmploymentType(lead);
  const monthlyIncome = parseMonthlyIncome(lead);
  const age = calculateAgeFromDOB(lead.dob);

  const meta = {
    empType,
    rawEmployment: lead.employment ?? lead.employmentType ?? "",
    monthlyIncome,
    age,
    dob: lead.dob ?? "",
    pincode: leadPincode,
  };

  if (!mobile || !leadPincode) {
    return { reason: "MISSING_REQUIRED_FIELD", meta };
  }

  if (allowedPincodes.size > 0 && !allowedPincodes.has(leadPincode)) {
    return { reason: "EXCLUDED_PINCODE", meta };
  }

  if (empType.toUpperCase() !== REQUIRED_EMPLOYMENT_TYPE) {
    return { reason: "NON_SALARIED", meta };
  }

  if (Number.isNaN(monthlyIncome) || monthlyIncome < MIN_MONTHLY_INCOME) {
    return { reason: "INCOME_BELOW_25000", meta };
  }

  if (age === null) {
    return { reason: "INVALID_OR_MISSING_DOB", meta };
  }

  if (age < MIN_AGE || age > MAX_AGE) {
    return { reason: "AGE_OUT_OF_RANGE_21_55", meta };
  }

  return null;
}

async function postWithRetry(url, payload, retries = MAX_RETRIES) {
  let attempt = 0;
  while (true) {
    try {
      return await axiosClient.post(url, payload, {
        headers: getHeaders(payload),
      });
    } catch (err) {
      const status = err.response?.status;
      const isRetryable =
        attempt < retries &&
        (!err.response || status === 429 || status === 502 || status === 503 || status === 504);

      if (!isRetryable) {
        throw err;
      }

      attempt++;
      const backoffMs = status === 429 ? 1500 * attempt : 600 * attempt;
      await sleep(backoffMs);
    }
  }
}

async function markLeadStatus(leadCol, leadId, statusTag, apiEntry = null) {
  if (!leadId) return;

  const updateDoc = {
    $addToSet: {
      processed: `${LENDER_NAME}: ${statusTag}`,
    },
  };

  if (SAVE_ON_LEAD && apiEntry) {
    updateDoc.$push = {
      RefArr: {
        name: LENDER_NAME,
        createdAt: new Date().toISOString(),
      },
      apiResponse: {
        name: LENDER_NAME,
        ...apiEntry,
        createdAt: new Date().toISOString(),
      },
    };
  }

  await leadCol.updateOne({ _id: leadId }, updateDoc);
}

async function processLead(item, leadCol, responseCol) {
  currentActiveRequests++;
  const mobile = item.phone || item.mobile || item.contact || "";
  log("INFO", `🟢 [START] Lead: ${mobile} | Active: ${currentActiveRequests}`);

  try {
    const skipResult = evaluateSkip(item);
    if (skipResult) {
      log(
        "WARN",
        `Skipped lead ${mobile} due to: ${skipResult.reason} | ${JSON.stringify(skipResult.meta)}`
      );
      await markLeadStatus(leadCol, item._id, `skipped_${skipResult.reason}`);
      return false;
    }

    const email = item.email || "test@gmail.com";

    // 1. Check Duplicate Lead API
    const duplicatePayload = {
      partner_name: PARTNER_NAME,
      mobile_no: String(mobile),
      email_id: String(email),
    };

    const duplicateRes = await postWithRetry(DUPLICATE_CHECK_URL, duplicatePayload);
    const duplicateData = duplicateRes.data || {};
    const canProceed = duplicateData?.duplicateStatusCode === 1;
    const casheResponseObj = { DuplicateCheck: duplicateData };

    if (!canProceed) {
      await responseCol.insertOne({
        phone: mobile,
        name: item.name || "",
        pan: item.pan || "",
        status: "NOT_ELIGIBLE",
        api_response: casheResponseObj,
        createdAt: new Date().toISOString().slice(0, 10),
      });

      await markLeadStatus(leadCol, item._id, "NOT_ELIGIBLE", casheResponseObj);
      return false;
    }

    // 2. Create Customer API
    const { firstName, lastName } = parseName(item.name);
    const formattedDob = formatDOBCasheDDMMYYYY(item.dob);
    const monthlyIncome = parseMonthlyIncome(item);
    const loanAmt = String(item.loanAmount || 50000);
    const validAadhaar = extractValidAadhaar(item);

    const personalInfo = {
      "First Name": firstName,
      "Last Name": lastName,
      DOB: formattedDob,
      Gender: formatGenderCashe(item.gender),
      "Address Line 1": String(item.address || item.completeaddress || "Main Road"),
      "Address Line 2": String(item.addressLine2 || "Ambadi"),
      "Landmark (Address Line 3)": String(item.landmark || "Near HDFC"),
      Pincode: String(item.pincode || "125055"),
      City: String(item.city || "Fatehabad"),
      State: String(item.state || "HARYANA").toUpperCase(),
      "Type of Accommodation": String(item.accommodationType || "Own"),
      PAN: String(item.pan || "ABCDE1234F").toUpperCase(),
      "Highest Qualification": String(item.qualification || "Postgraduate"),
      residing_with: String(item.residingWith || "Family"),
      number_of_years_at_current_address: String(item.yearsAtAddress || "More than five years"),
      marital_status: String(item.maritalStatus || "Married"),
      spouse_employment_status: String(item.spouseEmployment || "Employed"),
      number_of_kids: String(item.kidsCount || "One"),
    };

    if (validAadhaar) {
      personalInfo.Aadhaar = validAadhaar;
    }

    const ekycCustomer = {
      poa: {
        co: String(item.poaCo || "S/O: Parent Name"),
        street: String(item.poaStreet || "Main Street"),
        house: String(item.poaHouse || "House 1"),
        lm: String(item.poaLm || "Near Park"),
        vtc: String(item.poaVtc || "City Center"),
        subdist: String(item.poaSubdist || "District Sub"),
        dist: String(item.city || "Fatehabad"),
        state: String(item.state || "HARYANA").toUpperCase(),
        pc: String(item.pincode || "125055"),
        po: String(item.poaPo || "Main Post Office"),
      },
      name: `${firstName} ${lastName}`,
      dob: formattedDob,
      gender: formatGenderShort(item.gender),
      "compressed-address": String(
        item.compressedAddress ||
          `${item.address || item.completeaddress || ""}, ${item.city || ""}\n${item.pincode || ""}`
      ),
    };

    if (validAadhaar) {
      ekycCustomer.aadhar_no = validAadhaar;
    }

    const createPayload = {
      partner_name: PARTNER_NAME,
      reference_Id: String(item._id || "123"),
      applicant_id: String(item.applicant_id || "234"),
      loan_amount: loanAmt,
      product_type_name: String(item.product_type_name || "CASHe_90"),
      "Personal Information": personalInfo,
      "Applicant Information": {
        "Company Name": String(item.companyName || "TechCorp"),
        "Office Phone no": String(item.officePhone || "04023456789"),
        Designation: String(item.designation || "Supervisor"),
        "Monthly Income": String(monthlyIncome),
        "Number of Years in Current Work": String(item.yearsInWork || "5"),
        "Official Email": String(item.officialEmail || email),
        "Office Address 1": String(item.officeAddress1 || "Sakinaka"),
        "Office Address 2": String(item.officeAddress2 || "Andheri"),
        "Landmark (Office)": String(item.officeLandmark || "Near SBI"),
        "Office Pincode": String(item.officePincode || "410256"),
        "Office City": String(item.officeCity || "Adilabad"),
        "Office State": String(item.officeState || "TELANGANA"),
        "Working Since": String(item.workingSince || "29-07-2019"),
        "Employment Type": "Salaried",
        "Salary ReceivedTypeId": String(item.salaryReceivedTypeId || "1"),
        work_sector: String(item.workSector || "Information Technology"),
        job_function: String(item.jobFunction || "IT and Engineering"),
        organization: String(item.organization || "Private Company"),
      },
      "Financial Information": {
        "Primary Existing Bank Name": String(item.bankName || "HDFC Bank"),
        "Account number": String(item.accountNumber || "23982983239832"),
        "IFSC Code": String(item.ifscCode || "KKBK0000963"),
      },
      "Partner Bank Details": {
        "Primary Existing Bank Name": String(item.partnerBankName || "Axis Bank"),
        "Account number": String(item.partnerAccountNumber || "12324234234"),
        "IFSC Code": String(item.partnerIfscCode || "UTIB0000008"),
        Remarks: String(item.bankRemarks || "Anything about bank details"),
      },
      "Contact Information": {
        Mobile: mobile,
        "Email Id": email,
      },
      "e-KYC Customer": ekycCustomer,
    };

    const createRes = await postWithRetry(CREATE_CUSTOMER_URL, createPayload);
    const createData = createRes.data || {};
    casheResponseObj.CreateCustomer = createData;

    const isSuccess =
      String(createData?.status || "").toUpperCase() === "OK" &&
      Number(createData?.statusCode) === 200;

    await responseCol.insertOne({
      phone: mobile,
      name: item.name || "",
      pan: item.pan || "",
      status: isSuccess ? "SUCCESS_PROCESSED" : "FAILED_RESPONSE",
      api_response: casheResponseObj,
      createdAt: new Date().toISOString().slice(0, 10),
    });

    await markLeadStatus(
      leadCol,
      item._id,
      isSuccess ? "SUCCESS" : "FAILED_RESPONSE",
      casheResponseObj
    );

    return isSuccess;
  } catch (err) {
    const errData = err.response?.data || err.message;
    log("ERROR", `API Error for lead ${mobile}: ${JSON.stringify(errData)}`);

    await responseCol.insertOne({
      phone: mobile,
      name: item.name || "",
      pan: item.pan || "",
      status: "FAILED_ERROR",
      api_response: { error: errData },
      createdAt: new Date().toISOString().slice(0, 10),
    });

    await markLeadStatus(leadCol, item._id, "ERROR", { error: errData });
    return false;
  } finally {
    currentActiveRequests = Math.max(0, currentActiveRequests - 1);
    log("INFO", `🔴 [END] Lead: ${mobile} | Active: ${currentActiveRequests}`);
  }
}

async function workerLoop(workerId, leadCol, responseCol) {
  const query = {
    processed: {
      $not: { $regex: new RegExp(`^${LENDER_NAME}:`, "i") },
    },
  };

  const lockUpdate = {
    $addToSet: { processed: `${LENDER_NAME}: IN_PROGRESS` },
  };

  while (true) {
    const lead = await leadCol.findOneAndUpdate(query, lockUpdate, {
      returnDocument: "after",
    });

    if (!lead) {
      log("INFO", `✅ Worker #${workerId}: Queue empty, exiting.`);
      break;
    }

    totalFetched++;
    const success = await processLead(lead, leadCol, responseCol);
    if (success) {
      totalProcessed++;
    }

    if (DELAY_MS > 0) {
      await sleep(DELAY_MS);
    }
  }
}

async function main() {
  if (!MONGO_URI) {
    log("ERROR", "❌ MONGO_URI_COVER is not defined in the environment variables (.env).");
    return;
  }

  if (allowedPincodes.size === 0) {
    log("ERROR", "❌ No pincodes loaded from Excel. Aborting execution.");
    return;
  }

  const client = new MongoClient(MONGO_URI, { maxPoolSize: CONCURRENCY_LIMIT * 3 });
  try {
    await client.connect();
    log("INFO", `✅ MongoDB Connected | Workers: ${CONCURRENCY_LIMIT} | Delay: ${DELAY_MS}ms`);

    const db = client.db(DB_NAME);
    const leadCol = db.collection(LEAD_COLLECTION);
    const responseCol = db.collection(RESPONSE_COLLECTION);

    await leadCol.createIndex({ processed: 1 }).catch(() => {});

    const workers = [];
    for (let i = 1; i <= CONCURRENCY_LIMIT; i++) {
      workers.push(workerLoop(i, leadCol, responseCol));
    }

    await Promise.all(workers);

    log("INFO", `----- SUMMARY -----\nTOTAL FETCHED: ${totalFetched}\nPROCESSED: ${totalProcessed}`);
    await client.close();
  } catch (err) {
    log("ERROR", `Fatal error: ${err.message}`);
    if (client) await client.close();
  }
}

main();
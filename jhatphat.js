const { MongoClient } = require("mongodb");
const axios = require("axios");
const path = require("path");
const XLSX = require("xlsx");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI_COVER || process.env.MONGO_URI || "";
const DB_NAME = process.env.DB_NAME || "coverloop";

const LEAD_COLLECTION = process.env.LEAD_COLLECTION || "keshvadb";
const RESPONSE_COLLECTION =
  process.env.JHATPAT_RESPONSE_COLLECTION || "jhatpat_response";

const BASE_URL =
  process.env.JHATPAT_BASE_URL ||
  "https://apilm.jhatpatcash.com/api/v1/marketplace/covermantra";
const AUTH_HEADER =
  process.env.JHATPAT_AUTH_HEADER ||
  "cGtfMkQ0QkZBQzA2MUQwRUEwMUI1NTA0NjBFQjg5NUIxQTQ6c2tfMjNhYzBiZjI4OTEzYmMzZGY0OTliMjcxYzlhNGE2YTg5NWE3MmI2OTNhZTk1ZDI4NTkyNDA4ZWIwNWQ1MTdjZA==";
const LENDER_NAME = "covermantra_marketplace";

const PINCODE_FILE_PATH = path.join(__dirname, "xlsx", "jhatphat1.xlsx");

const MIN_AGE = Number(process.env.JHATPAT_MIN_AGE || 21);
const MAX_AGE = Number(process.env.JHATPAT_MAX_AGE || 55);
const MIN_INCOME = Number(process.env.JHATPAT_MIN_INCOME || 35000);

const REQUEST_TIMEOUT = Number(process.env.REQUEST_TIMEOUT_MS || 15000);
const MAX_SUCCESS_LIMIT = Number(process.env.MAX_SUCCESS_LIMIT || 1000);

// Excel se Pincode Load karne ka function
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
        const cleanPin = String(row[pinKey]).replace(/\D/g, "").trim();
        if (/^\d{6}$/.test(cleanPin)) {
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

function parseIncome(raw) {
  const num = Number(
    String(raw.monthly_income ?? raw.income ?? raw.salary ?? "").replace(
      /[^0-9.]/g,
      ""
    )
  );
  return Number.isFinite(num) ? num : 0;
}

const allowedPincodes = loadValidPincodes();

async function run() {
  if (!MONGO_URI) {
    console.error("❌ Missing MONGO_URI_COVER or MONGO_URI in environment.");
    return;
  }

  if (allowedPincodes.size === 0) {
    console.log(
      `❌ No pincodes loaded from Excel. Please check path: ${PINCODE_FILE_PATH}`
    );
    return;
  }

  const client = new MongoClient(MONGO_URI);

  try {
    await client.connect();
    console.log("✅ MongoDB Connected Successfully");
    console.log(
      `🎯 Criteria -> Age: ${MIN_AGE}-${MAX_AGE} | Income >= ₹${MIN_INCOME} | Success Limit: ${MAX_SUCCESS_LIMIT}\n`
    );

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
    let successCount = 0;
    let totalScanned = 0;

    for await (const lead of cursor) {
      if (successCount >= MAX_SUCCESS_LIMIT) {
        console.log(
          `\n🎉 Target reached: ${MAX_SUCCESS_LIMIT} successful leads created. Stopping script.`
        );
        break;
      }

      totalScanned++;
      const mobile = String(lead.phone || lead.mobile || "")
        .replace(/\D/g, "")
        .slice(-10);
      const pan = String(lead.pancard || lead.pan || "")
        .toUpperCase()
        .trim();
      const pincode = String(lead.pincode || lead.pin || "")
        .replace(/\D/g, "")
        .slice(0, 6);

      if (!mobile || !/^[6-9]\d{9}$/.test(mobile) || !pan || !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
        console.log(
          `[${totalScanned}] ⚠️ Skipping lead ${lead._id}: Invalid/missing phone (${mobile}) or PAN (${pan})`
        );
        await leadCol.updateOne(
          { _id: lead._id },
          { $addToSet: { processed: `${LENDER_NAME}: skipped_invalid_kyc_fields` } }
        );
        continue;
      }

      // 1. Pincode Check from Excel List
      if (!allowedPincodes.has(pincode)) {
        console.log(
          `[${totalScanned}] ⚠️ Skipping lead ${mobile}: Pincode ${pincode} not in Excel list.`
        );
        await leadCol.updateOne(
          { _id: lead._id },
          { $addToSet: { processed: `${LENDER_NAME}: skipped_invalid_pincode` } }
        );
        continue;
      }

      // 2. Income Check (>= 35000)
      const monthlyIncome = parseIncome(lead);
      if (monthlyIncome < MIN_INCOME) {
        console.log(
          `[${totalScanned}] ⚠️ Skipping lead ${mobile}: Income ₹${monthlyIncome} below ₹${MIN_INCOME}.`
        );
        await leadCol.updateOne(
          { _id: lead._id },
          { $addToSet: { processed: `${LENDER_NAME}: skipped_low_income` } }
        );
        continue;
      }

      // 3. Age Check (21 - 55)
      const rawDob = lead.dob || lead.dateOfBirth || lead.date_of_birth;
      const age = calculateAge(rawDob);
      if (age === null || age < MIN_AGE || age > MAX_AGE) {
        console.log(
          `[${totalScanned}] ⚠️ Skipping lead ${mobile}: Age ${age ?? "N/A"} outside ${MIN_AGE}-${MAX_AGE}.`
        );
        await leadCol.updateOne(
          { _id: lead._id },
          { $addToSet: { processed: `${LENDER_NAME}: skipped_invalid_age` } }
        );
        continue;
      }

      console.log(
        `\n[Success ${successCount}/${MAX_SUCCESS_LIMIT} | Scanned ${totalScanned}] Mobile: ${mobile} | PAN: ${pan} | Pin: ${pincode} | Age: ${age} | Income: ₹${monthlyIncome}`
      );

      try {
        // 1. Dedupe API Call
        const dedupeRes = await axios.post(
          `${BASE_URL}/dedupe`,
          {
            mobile: mobile,
            pancard: pan,
          },
          {
            headers: {
              "Content-Type": "application/json",
              "x-api-credential": AUTH_HEADER,
            },
            timeout: REQUEST_TIMEOUT,
          }
        );

        if (dedupeRes.data && dedupeRes.data.message === "Dedup Fail") {
          console.log(`🛑 Dedupe Fail: Already existing customer.`);
          await leadCol.updateOne(
            { _id: lead._id },
            { $addToSet: { processed: `${LENDER_NAME}: dedupe_failed` } }
          );
          continue;
        }

        await new Promise((r) => setTimeout(r, 500));

        // 2. Lead Create API Call
        const leadPayload = {
          customer_email: lead.email || "customer@covermantra.com",
          mobile_number: mobile,
          pancard: pan,
          loan_purpose: "Personal Loan",
          employee_type: lead.employment_type || lead.employment || "Salaried",
          salary_mode: "Bank Transfer",
          monthly_income: monthlyIncome,
          salary_date: Number(lead.salary_date) || 5,
          pincode: pincode,
          consent: true,
          consent_date_time: new Date().toISOString(),
        };

        const leadRes = await axios.post(`${BASE_URL}/lead_create`, leadPayload, {
          headers: {
            "Content-Type": "application/json",
            "x-api-credential": AUTH_HEADER,
          },
          timeout: REQUEST_TIMEOUT,
        });

        if (leadRes.data && leadRes.data.success && leadRes.data.data) {
          const data = leadRes.data.data;
          console.log(`✅ Success! LeadID: ${data.leadID}`);

          await responseCol.insertOne({
            userId: lead._id,
            phone: mobile,
            pan: pan,
            name: lead.name || "",
            age: age,
            monthly_income: monthlyIncome,
            status: "SUCCESS",
            leadID: data.leadID,
            customerID: data.customerID,
            breDecision: data.breDecision,
            offeredAmount: data.offeredAmount || 0,
            redirectUrl: data.redirectUrl,
            createdAt: new Date(),
          });

          await leadCol.updateOne(
            { _id: lead._id },
            {
              $set: { status: "lead_created" },
              $addToSet: { processed: `${LENDER_NAME}: lead_created` },
            }
          );

          successCount++;
        } else {
          console.log(`⚠️ Lead create unexpected response: ${JSON.stringify(leadRes.data)}`);
          await leadCol.updateOne(
            { _id: lead._id },
            { $addToSet: { processed: `${LENDER_NAME}: failed` } }
          );
        }
      } catch (err) {
        const errorMsg = err.response
          ? JSON.stringify(err.response.data)
          : err.message;
        console.log(`❌ Error: ${errorMsg}`);

        await leadCol.updateOne(
          { _id: lead._id },
          { $addToSet: { processed: `${LENDER_NAME}: failed` } }
        );
      }
    }

    console.log(`\n================ SUMMARY ================`);
    console.log(`Total Scanned: ${totalScanned}`);
    console.log(`Successful Leads Created: ${successCount}`);
    console.log(`=========================================`);

    await client.close();
    console.log("🔒 MongoDB connection closed");
  } catch (err) {
    console.error(`Fatal error: ${err.message}`);
    if (client) await client.close();
  }
}

run();
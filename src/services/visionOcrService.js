const https = require('https');
const AppConfig = require('../models/AppConfig');
const { generateJson } = require('./geminiClient');
const { matchStoneByImage } = require('./stoneMatchService');
const { calculateSlabRowArea } = require('./estimationService');

async function getVisionKey() {
  const usable = key => typeof key === 'string' && key.trim() && !key.trim().startsWith('your_');
  try {
    const config = await AppConfig.findOne({ key: 'global_config' }).lean();
    const dbKey = config?.api_keys?.google_vision_api_key;
    if (usable(dbKey)) return dbKey.trim();
  } catch (err) {
    // fallback to process.env
  }
  return usable(process.env.GOOGLE_VISION_API_KEY) ? process.env.GOOGLE_VISION_API_KEY.trim() : '';
}

/**
 * Execute Cloud Vision REST Annotate API
 */
function callCloudVision(apiKey, requests) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({ requests });
    const req = https.request({
      hostname: 'vision.googleapis.com',
      path: `/v1/images:annotate?key=${apiKey}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 400 || parsed.error) {
            return reject(new Error(parsed.error?.message || `Cloud Vision HTTP ${res.statusCode}`));
          }
          resolve(parsed.responses?.[0] || {});
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

const ESTIMATE_SCHEMA = {
  type: 'object',
  properties: {
    detected_type: { type: 'string', enum: ['slab', 'particular'] },
    measurement_unit: { type: 'string', enum: ['inch', 'cm', 'feet'] },
    area_unit: { type: 'string', enum: ['sqft', 'sqm'] },
    unit_price: { type: 'number' },
    customer_name: { type: 'string' },
    customer_mobile: { type: 'string' },
    slab_rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          serial_number: { type: 'integer' },
          length: { type: 'number' },
          width: { type: 'number' }
        },
        required: ['serial_number', 'length', 'width']
      }
    },
    particular_items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          serial_number: { type: 'integer' },
          particular_name: { type: 'string' },
          quantity: { type: 'number' },
          unit: { type: 'string', enum: ['sqft', 'piece'] },
          unit_price: { type: 'number' }
        },
        required: ['serial_number', 'particular_name', 'quantity', 'unit', 'unit_price']
      }
    },
    notes: { type: 'string' }
  },
  required: ['detected_type', 'measurement_unit', 'area_unit', 'unit_price', 'slab_rows', 'particular_items']
};

/**
 * ------------------------------------------------------------------------
 * ESTIMATION DOCUMENT / MEASUREMENT SLIP OCR PARSER
 * Works with Gemini Vision API OR Google Cloud Vision DOCUMENT_TEXT_DETECTION
 * ------------------------------------------------------------------------
 */
async function parseEstimateFromImage({ base64Image, mimeType = 'image/jpeg', estimateType = 'auto' }) {
  const visionKey = await getVisionKey();
  const cleanData = base64Image.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();

  let parsedResult = null;
  let lastError = '';

  // 1. Gemini reads both handwritten and printed slips
  try {
    const typeHint = ['slab', 'particular'].includes(estimateType)
      ? `\nThe user says this is a "${estimateType}" estimation.`
      : '';
    const prompt = `You are an automated document parsing engine for the Indian Natural Stone and Marble trade.
Inspect this handwritten or printed stone challan, ledger slip, or invoice note.
Determine if this is:
1. "slab" estimation (measurements of individual marble/granite slabs with serial number, length, and width)
2. "particular" estimation (itemized billing list with particular name, quantity, unit, and unit price)
Copy only values that are visible. Use 0 or an empty string for anything missing, and leave the list that does not apply empty. Put other terms, challan numbers and dates in notes.${typeHint}`;

    const { data } = await generateJson({
      input: [
        { type: 'text', text: prompt },
        { type: 'image', data: cleanData, mime_type: mimeType || 'image/jpeg', resolution: 'high' }
      ],
      schema: ESTIMATE_SCHEMA,
      deadlineMs: 35000
    });
    parsedResult = data;
  } catch (err) {
    lastError = err.message;
  }

  // 2. Google Cloud Vision DOCUMENT_TEXT_DETECTION fallback
  if (!parsedResult && visionKey) {
    try {
      const gvResponse = await callCloudVision(visionKey, [{
        image: { content: cleanData },
        features: [{ type: 'DOCUMENT_TEXT_DETECTION' }]
      }]);

      const fullText = gvResponse.fullTextAnnotation?.text || '';
      if (!fullText) {
        throw new Error('No legible text detected on the document.');
      }

      // Regex parse measurement rows: e.g. "1 120 70" or "105 x 65" or "105*65"
      const lines = fullText.split('\n');
      const slabRows = [];
      let rowIdx = 1;

      for (const line of lines) {
        const nums = line.match(/\b\d+(\.\d+)?\b/g);
        if (nums && nums.length >= 2) {
          const l = parseFloat(nums[nums.length - 2]);
          const w = parseFloat(nums[nums.length - 1]);
          if (l >= 10 && w >= 10 && l <= 500 && w <= 500) {
            slabRows.push({ serial_number: rowIdx++, length: l, width: w });
          }
        }
      }

      parsedResult = {
        detected_type: 'slab',
        measurement_unit: 'inch',
        area_unit: 'sqft',
        unit_price: 0,
        customer_name: '',
        customer_mobile: '',
        slab_rows: slabRows,
        notes: `Extracted via Google Cloud Vision OCR (${slabRows.length} measurements identified)`
      };
    } catch (err) {
      console.warn('Cloud Vision Document OCR error:', err.message);
      lastError = err.message;
    }
  }

  if (!parsedResult) {
    throw new Error(lastError || 'Unable to parse document via Vision OCR. Please verify your Google API key.');
  }

  // Calculations
  if (parsedResult.detected_type === 'slab' && Array.isArray(parsedResult.slab_rows)) {
    const mUnit = parsedResult.measurement_unit || 'inch';
    const aUnit = parsedResult.area_unit || 'sqft';
    const uPrice = Number(parsedResult.unit_price) || 0;

    let totalArea = 0;
    const computedRows = parsedResult.slab_rows.map((r, i) => {
      const l = Number(r.length) || 0;
      const w = Number(r.width) || 0;
      const rowArea = calculateSlabRowArea(l, w, mUnit, aUnit);
      totalArea += rowArea;
      return {
        serial_number: r.serial_number || (i + 1),
        length: l,
        width: w,
        calculated_area: rowArea
      };
    });

    const roundedArea = Math.round(totalArea * 100) / 100;
    const totalAmount = Math.round(roundedArea * uPrice);

    return {
      type: 'slab',
      measurement_unit: mUnit,
      area_unit: aUnit,
      unit_price: uPrice,
      customer_name: parsedResult.customer_name || '',
      customer_mobile: parsedResult.customer_mobile || '',
      rows: computedRows,
      total_rows: computedRows.length,
      total_area: roundedArea,
      total_amount: totalAmount,
      raw_notes: parsedResult.notes || ''
    };
  }

  if (parsedResult.detected_type === 'particular' && Array.isArray(parsedResult.particular_items)) {
    const items = parsedResult.particular_items.map((item, i) => {
      const qty = Number(item.quantity) || 1;
      const uPrice = Number(item.unit_price) || 0;
      return {
        serial_number: item.serial_number || (i + 1),
        particular_name: item.particular_name || `Item #${i + 1}`,
        quantity: qty,
        unit: item.unit || 'sqft',
        unit_price: uPrice,
        amount: Math.round(qty * uPrice)
      };
    });

    const totalAmount = items.reduce((acc, curr) => acc + (curr.amount || 0), 0);

    return {
      type: 'particular',
      customer_name: parsedResult.customer_name || '',
      customer_mobile: parsedResult.customer_mobile || '',
      items,
      total_items: items.length,
      total_amount: totalAmount,
      raw_notes: parsedResult.notes || ''
    };
  }

  return parsedResult;
}

module.exports = {
  matchStoneByImage,
  parseEstimateFromImage
};

/** @jest-environment ./tests/helpers/nodeFetchEnvironment.js */
const http = require('http');
const mongoose = require('mongoose');
const request = require('supertest');
const sharp = require('sharp');

// The real Google SDK runs against this local server, so request format is covered too.
let gemini;
let calls;
let reply;

const app = require('../server');
const GraniteColor = require('../src/models/GraniteColor');
const Product = require('../src/models/Product');
const AppConfig = require('../src/models/AppConfig');

const solid = async (r, g, b) => (await sharp({
  create: { width: 40, height: 40, channels: 3, background: { r, g, b } }
}).png().toBuffer());
const dataUrl = async (...rgb) => `data:image/png;base64,${(await solid(...rgb)).toString('base64')}`;

const analysis = extra => ({
  is_stone: true,
  stone_type: 'Granite',
  primary_color: 'Pink',
  secondary_colors: ['Grey'],
  texture_pattern: 'Speckled',
  commercial_names: [],
  finish: 'Polished',
  recommended_applications: ['Flooring'],
  comparisons: [],
  ...extra
});
const row = (reference, score, same = false) => ({
  reference, color: score, pattern: score, grain: score, same_variety: same
});
const ok = data => ({
  status: 200,
  body: {
    id: 'i1', object: 'interaction', status: 'completed', model: 'm',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(data) }] }]
  }
});
const fail = (status, message = 'x') => ({ status, body: { error: { code: status, message } } });
const imageCount = call => call.body.input.filter(p => p.type === 'image').length;
const scan = async () => request(app).post('/api/v1/ocr/stone-match')
  .attach('image', await solid(200, 150, 150), { filename: 'a.png', contentType: 'image/png' });

const oldEnv = { ...process.env };

beforeAll(async () => {
  gemini = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const call = { url: req.url, body: JSON.parse(raw) };
      calls.push(call);
      const out = reply(call, calls.length);
      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise(r => gemini.listen(0, '127.0.0.1', r));
  process.env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${gemini.address().port}`;
  process.env.AI_RATE_LIMIT_MAX = '1000';
});

beforeEach(async () => {
  calls = [];
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.GEMINI_MODEL = 'main-model';
  process.env.GEMINI_FALLBACK_MODEL = 'backup-model';
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await GraniteColor.create([
    { name: 'Chima Pink', image: await dataUrl(210, 150, 150), sort_order: 1 },
    { name: 'Rajasthan Black', image: await dataUrl(20, 20, 20), sort_order: 2 },
    { name: 'Blocked Host', image: 'https://169.254.169.254/x.jpg', sort_order: 3 }
  ]);
});

afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  process.env = oldEnv;
  await new Promise(r => gemini.close(r));
});

const addProduct = async (name, extra = {}) => Product.create({
  vendorId: new mongoose.Types.ObjectId(),
  name,
  category: 'Granite',
  business_type: 'manufacturer',
  images: [await dataUrl(200, 140, 140)],
  ...extra
});

describe('POST /api/v1/ocr/stone-match', () => {
  it('ranks catalogue varieties by the visual scores', async () => {
    reply = () => ok(analysis({ comparisons: [row(2, 20), row(1, 94, true)] }));
    const res = await scan();

    expect(res.status).toBe(200);
    expect(res.body.data.matched_granite_colors).toEqual([
      expect.objectContaining({ name: 'Chima Pink', similarity_score: 94, match_type: 'Exact Match' })
    ]);
    // Customer photo + 2 readable references; the disallowed host was never fetched.
    expect(imageCount(calls[0])).toBe(3);
    expect(calls[0].body.response_format.schema.required).toContain('comparisons');
    expect(calls[0].body.store).toBe(false);
  });

  it('weights color, pattern and grain, and caps different varieties below exact', async () => {
    reply = () => ok(analysis({
      comparisons: [
        { reference: 1, color: 100, pattern: 60, grain: 40, same_variety: false },
        row(2, 98, false)
      ]
    }));
    const { matched_granite_colors: colors } = (await scan()).body.data;
    expect(colors.map(c => [c.name, c.similarity_score, c.match_type])).toEqual([
      ['Rajasthan Black', 89, 'Close Match'],
      ['Chima Pink', 71, 'Similar Stone']
    ]);
  });

  it('ignores references that do not exist or repeat', async () => {
    reply = () => ok(analysis({ comparisons: [row(99, 99, true), row(0, 99, true), row(1, 80), row(1, 99, true)] }));
    const { matched_granite_colors: colors } = (await scan()).body.data;
    expect(colors.map(c => c.similarity_score)).toEqual([80]);
  });

  it('scores products from their photos, not their text', async () => {
    await addProduct('Chima Pink Slab');
    await addProduct('Plain Slab', { description: 'delivered fast' });
    await addProduct('Pink Diamond Blade', { category: 'Diamond Blade' });
    reply = (call, n) => (n === 1
      ? ok(analysis({ comparisons: [row(1, 95, true)] }))
      : ok({ comparisons: [row(1, 61), row(2, 93, true)] }));
    const { data } = (await scan()).body;

    expect(imageCount(calls[1])).toBe(3); // photo + 2 stone products, no blade
    expect(data.matches.map(m => [m.name, m.similarity_score])).toEqual([
      ['Plain Slab', 93],
      ['Chima Pink Slab', 61]
    ]);
  });

  it('still identifies the stone when product comparison fails', async () => {
    await addProduct('Chima Pink Slab');
    reply = (call, n) => (n === 1 ? ok(analysis({ comparisons: [row(1, 95, true)] })) : fail(400));
    const res = await scan();
    expect(res.status).toBe(200);
    expect(res.body.data.products_compared).toBe(false);
    expect(res.body.data.matched_granite_colors).toHaveLength(1);
  });

  it('rejects photos that are not stone', async () => {
    reply = () => ok(analysis({ is_stone: false }));
    const res = await scan();
    expect(res.status).toBe(422);
    expect(res.body.errors.code).toBe('NOT_A_STONE');
  });

  it('rejects unreadable images without calling Gemini', async () => {
    const res = await request(app).post('/api/v1/ocr/stone-match').send({ image: 'bm90IGFuIGltYWdl' });
    expect(res.status).toBe(400);
    expect(res.body.errors.code).toBe('INVALID_IMAGE');
    expect(calls).toHaveLength(0);
  });

  it('retries a temporary failure, then uses the fallback model', async () => {
    reply = call => (call.body.model === 'main-model' ? fail(503) : ok(analysis()));
    const res = await scan();
    expect(calls.map(c => c.body.model)).toEqual(['main-model', 'main-model', 'backup-model']);
    expect(res.body.data.provider).toContain('backup-model');
  });

  it.each([
    [403, 'GEMINI_KEY_REJECTED', 1],
    [404, 'GEMINI_MODEL_NOT_FOUND', 2],
    [429, 'GEMINI_QUOTA_EXCEEDED', 4]
  ])('reports HTTP %i as %s without leaking provider text', async (status, code, count) => {
    reply = () => fail(status, 'secret-detail');
    const res = await scan();
    expect(res.status).toBe(503);
    expect(res.body.errors).toEqual({ code });
    expect(JSON.stringify(res.body)).not.toContain('secret-detail');
    expect(calls).toHaveLength(count);
  });

  it('reports a missing key, and accepts one saved in the admin panel', async () => {
    process.env.GEMINI_API_KEY = 'your_gemini_api_key';
    reply = () => ok(analysis());
    expect((await scan()).body.errors.code).toBe('GEMINI_KEY_MISSING');
    await AppConfig.create({ key: 'global_config', api_keys: { gemini_api_key: 'db-key' } });
    expect((await scan()).status).toBe(200);
  });
});

describe('POST /api/v1/ocr/estimate-parse', () => {
  it('calculates totals from the values Gemini reads', async () => {
    reply = () => ok({
      detected_type: 'slab', measurement_unit: 'inch', area_unit: 'sqft', unit_price: 100,
      slab_rows: [{ serial_number: 1, length: 120, width: 60 }], particular_items: []
    });
    const res = await request(app).post('/api/v1/ocr/estimate-parse')
      .attach('image', await solid(255, 255, 255), { filename: 'a.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ type: 'slab', total_area: 50, total_amount: 5000 });
  });
});

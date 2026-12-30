const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const BusinessProfile = require('../src/models/BusinessProfile');
const ManufacturerCategory = require('../src/models/ManufacturerCategory');
const Product = require('../src/models/Product');
const Location = require('../src/models/Location');

describe('Manufacturer counts by category', () => {
  let granite, marble, state;

  const makeProfile = (company_name, manufacturer_category, extra = {}) => BusinessProfile.create({
    userId: new mongoose.Types.ObjectId(), business_type: 'manufacturer', status: 'active', company_name,
    manufacturer_category, address: { state: 'Rajasthan', district: 'Jalore' }, ...extra
  });
  const stateCount = async (q = '') =>
    (await request(app).get(`/api/manufacturers/states${q}`)).body.data[0].manufacturer_count;
  const cityCounts = async (q = '') =>
    (await request(app).get(`/api/manufacturers/cities?state_id=${state._id}${q}`)).body.data
      .map(c => [c.city_name, c.manufacturer_count]);

  beforeEach(async () => {
    granite = await ManufacturerCategory.create({ name: 'Granites Manufacturer', slug: 'granites-manufacturer' });
    marble = await ManufacturerCategory.create({ name: 'Marble Manufacturer', slug: 'marble-manufacturer' });
    state = await Location.create({ name: 'Rajasthan', districts: [{ name: 'Jalore' }, { name: 'Udaipur' }] });
    await makeProfile('Granite 1', granite._id);
    await makeProfile('Granite 2', granite._id);
    await makeProfile('No category', undefined);
    await makeProfile('Pending', marble._id, { status: 'pending' });
  });

  it('counts only the chosen category, plus vendors without one', async () => {
    expect(await stateCount()).toBe(3);
    expect(await stateCount(`?category=${granite._id}`)).toBe(3);
    expect(await stateCount(`?category=${marble._id}`)).toBe(1);
    expect(await cityCounts(`&category=${marble._id}`)).toEqual([['Jalore', 1], ['Udaipur', 0]]);
  });

  it('counts a granite factory that also sells marble, once', async () => {
    const seller = await makeProfile('Both', granite._id);
    for (const name of ['Slab A', 'Slab B']) {
      await Product.create({
        name, vendorId: new mongoose.Types.ObjectId(), businessProfileId: seller._id, category_id: marble._id
      });
    }
    expect(await stateCount(`?category=${marble._id}`)).toBe(2);
    expect(await stateCount(`?category=${granite._id}`)).toBe(4);
  });

  it('ignores an unknown category', async () => {
    expect(await stateCount('?category=abc')).toBe(3);
  });
});

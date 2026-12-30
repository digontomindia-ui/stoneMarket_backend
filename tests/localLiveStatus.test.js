const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../src/models/User');
const BusinessProfile = require('../src/models/BusinessProfile');
const TransportVehicle = require('../src/models/TransportVehicle');
const Location = require('../src/models/Location');

const HOUR = 60 * 60 * 1000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);
const fromNow = (hours) => new Date(Date.now() + hours * HOUR);

describe('Local Transport live status', () => {
  let token, profile, cityId, count;

  const makeDriver = async (name, extra = {}) => {
    count += 1;
    const user = await User.create({
      name, mobile: `98290000${10 + count}`, email: `d${count}@test.com`, password: 'password123', role: 'transport_local', status: 'active'
    });
    const created = await BusinessProfile.create({
      userId: user._id, business_type: 'transport_local', transport_category: 'local', company_name: name, status: 'active',
      address: { state: 'Rajasthan', district: 'Jalore', latitude: 25.34, longitude: 72.62 },
      owners: [{ name, phone: '9829011111' }], ...extra
    });
    return { profile: created, token: jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  };
  const put = (body, t = token) => request(app).put('/api/transport/live-status').set('Authorization', `Bearer ${t}`).send(body);
  const list = async (query = '') => (await request(app)
    .get(`/api/v1/transports/local/vehicles?city_id=${cityId}&latitude=25.35&longitude=72.62${query}`)).body.data;

  beforeEach(async () => {
    count = 0;
    const loc = await Location.create({ name: 'Rajasthan', state_code: 'RJ', slug: 'rajasthan', districts: [{ name: 'Jalore', slug: 'jalore' }] });
    cityId = loc.districts[0]._id;
    ({ profile, token } = await makeDriver('Kana Ram'));
  });

  it('a driver who never set a status is "unconfirmed" with no distance', async () => {
    const [d] = await list();
    expect(d.live_status.state).toBe('unconfirmed');
    expect(d.distance_km).toBeNull();
  });

  it('available with a location is active, with the distance to the driver', async () => {
    const res = await put({ status: 'available', latitude: 25.34, longitude: 72.62 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ state: 'active', has_location: true });
    const [d] = await list();
    expect(d.live_status.state).toBe('active');
    expect(d.distance_km).toBeCloseTo(1.1, 1);
  });

  it('available without a location is active but shows no distance', async () => {
    await put({ status: 'available' });
    const [d] = await list();
    expect(d.live_status.state).toBe('active');
    expect(d.distance_km).toBeNull();
  });

  it('on trip shows when the driver is free and hides the distance', async () => {
    await put({ status: 'available', latitude: 25.34, longitude: 72.62 });
    const res = await put({ status: 'on_trip', free_at: fromNow(2).toISOString() });
    expect(res.status).toBe(200);
    const [d] = await list();
    expect(d.live_status.state).toBe('on_trip');
    expect(new Date(d.live_status.free_at).getTime()).toBeGreaterThan(Date.now());
    expect(d.availability_status).toBe('in_service');
    expect(d.distance_km).toBeNull();
    expect(await list('&availability=available_now')).toHaveLength(0);
  });

  it('off duty removes the driver from the list, and available brings them back', async () => {
    await put({ status: 'off_duty' });
    expect(await list()).toHaveLength(0);
    await put({ status: 'available' });
    expect(await list()).toHaveLength(1);
  });

  it('an old "available" expires after 4 hours, and a finished trip is not active again', async () => {
    const set = (live_status) => BusinessProfile.updateOne({ _id: profile._id }, { live_status });
    await set({ status: 'available', latitude: 25.34, longitude: 72.62, updated_at: ago(5) });
    let [d] = await list();
    expect(d.live_status.state).toBe('unconfirmed');
    expect(d.distance_km).toBeNull();
    await set({ status: 'on_trip', free_at: ago(1), updated_at: ago(3) });
    [d] = await list();
    expect(d.live_status.state).toBe('unconfirmed');
  });

  it('lists active first, then unconfirmed, on trip, and long-silent drivers', async () => {
    const live = (l) => ({ live_status: l });
    await makeDriver('Trip', live({ status: 'on_trip', free_at: fromNow(3), updated_at: ago(1) }));
    await makeDriver('Recent', live({ status: 'available', updated_at: ago(6) }));
    await makeDriver('Far', live({ status: 'available', latitude: 25.6, longitude: 72.62, updated_at: ago(1) }));
    await makeDriver('Near', live({ status: 'available', latitude: 25.36, longitude: 72.62, updated_at: ago(1) }));
    expect((await list()).map(d => d.provider_name)).toEqual(['Near', 'Far', 'Recent', 'Trip', 'Kana Ram']);
  });

  it('a driver who adds a vehicle without a city stays in the city list, once', async () => {
    await TransportVehicle.create({ providerId: profile._id, service_type: 'local', registration_number: 'RJ16GA1288', payload_capacity: 4 });
    await put({ status: 'available', latitude: 25.34, longitude: 72.62 });
    const items = await list();
    expect(items).toHaveLength(1);
    expect(items[0].vehicle_id).toBeTruthy();
    expect(items[0].distance_km).toBeCloseTo(1.1, 1);
  });

  it('the vehicle switch in older app versions still hides and shows the driver', async () => {
    const v = await TransportVehicle.create({ providerId: profile._id, service_type: 'local', registration_number: 'RJ16GA1288', payload_capacity: 4 });
    const flip = (on) => request(app).patch(`/api/transport/vehicles/${v._id}/availability`).set('Authorization', `Bearer ${token}`)
      .send({ availability_status: on ? 'available_now' : 'in_service', is_active: on });
    await flip(false);
    expect(await list()).toHaveLength(0);
    await flip(true);
    const [d] = await list();
    expect(d.live_status.state).toBe('active');
  });

  it('rejects bad input', async () => {
    expect((await put({ status: 'on_trip' })).status).toBe(400);
    expect((await put({ status: 'on_trip', free_at: ago(1).toISOString() })).status).toBe(400);
    expect((await put({ status: 'available', latitude: 25 })).status).toBe(400);
    expect((await put({ status: 'busy' })).status).toBe(400);
  });

  it('never exposes the driver position publicly', async () => {
    await put({ status: 'available', latitude: 25.341234, longitude: 72.621234 });
    const pub = await request(app).get(`/api/v1/transport-providers/${profile._id}`);
    expect(pub.body.data.live_status.state).toBe('active');
    expect(JSON.stringify(pub.body)).not.toContain('25.341234');
    expect(JSON.stringify(await list())).not.toContain('25.341234');
    const plain = await BusinessProfile.findById(profile._id).lean();
    expect(plain.live_status).toBeUndefined();
  });
});

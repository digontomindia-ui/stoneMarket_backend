jest.mock('../src/services/fcmService', () => ({ sendPushNotification: jest.fn() }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../src/models/User');
const BusinessProfile = require('../src/models/BusinessProfile');
const TransportVehicle = require('../src/models/TransportVehicle');
const Location = require('../src/models/Location');
const { sendPushNotification } = require('../src/services/fcmService');
const { sendDueReminders } = require('../src/services/liveStatusReminders');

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
    sendPushNotification.mockClear();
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

  it('an old "available" expires after 2 hours, and a finished trip is not active again', async () => {
    const set = (live_status) => BusinessProfile.updateOne({ _id: profile._id }, { live_status });
    await set({ status: 'available', latitude: 25.34, longitude: 72.62, updated_at: ago(2.1) });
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

  it('lists a truck where it is now, not where it registered', async () => {
    // Registered in Jalore, standing in Udaipur
    await put({ status: 'available', latitude: 24.6, longitude: 73.7 });
    const loc = await Location.create({ name: 'Rajasthan 2', districts: [{ name: 'Udaipur' }] });
    const udaipur = await request(app).get(`/api/v1/transports/local/vehicles?city_id=${loc.districts[0]._id}`);
    expect(udaipur.body.data.map(d => [d.provider_name, d.is_nearby])).toEqual([['Kana Ram', true]]);
    expect(udaipur.body.meta).toMatchObject({ measured_from: 'city', radius_km: 50 });
    expect(await list()).toHaveLength(0);
  });

  it('measures from the customer only when they are near the chosen city', async () => {
    await put({ status: 'available', latitude: 25.34, longitude: 72.62 });
    const from = async (q) => (await request(app)
      .get(`/api/v1/transports/local/vehicles?city_id=${cityId}${q}`)).body;
    const near = await from('&latitude=25.44&longitude=72.62');
    expect(near.meta.measured_from).toBe('customer');
    expect(near.data[0].distance_km).toBeCloseTo(11.1, 1);
    const delhi = await from('&latitude=28.61&longitude=77.2');
    expect(delhi.meta.measured_from).toBe('city');
    expect(delhi.data[0].distance_km).toBeLessThan(2);
  });

  it('a city without known coordinates still lists its registered drivers', async () => {
    await put({ status: 'available', latitude: 25.34, longitude: 72.62 });
    await BusinessProfile.updateOne({ _id: profile._id }, { 'address.district': 'Newtown' });
    const loc = await Location.create({ name: 'State 3', districts: [{ name: 'Newtown' }] });
    const res = await request(app).get(`/api/v1/transports/local/vehicles?city_id=${loc.districts[0]._id}&latitude=28.6&longitude=77.2`);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ is_nearby: false, distance_km: null });
    expect(res.body.meta.measured_from).toBeNull();
  });

  it('space available shows the free tons and is trusted for 1 hour', async () => {
    const res = await put({ status: 'space_available', free_capacity_ton: 20, latitude: 25.34, longitude: 72.62 });
    expect(res.body.data).toMatchObject({ state: 'space', free_capacity_ton: 20 });
    let [d] = await list();
    expect(d.live_status).toMatchObject({ state: 'space', free_capacity_ton: 20 });
    expect(d.is_nearby).toBe(true);
    await BusinessProfile.updateOne({ _id: profile._id }, { 'live_status.updated_at': ago(1.1) });
    [d] = await list();
    expect(d.live_status.state).toBe('unconfirmed');
    expect((await put({ status: 'space_available' })).status).toBe(400);
    expect((await put({ status: 'space_available', free_capacity_ton: 0 })).status).toBe(400);
  });

  describe('reminders', () => {
    let customer;
    const noon = () => { const d = new Date(); d.setUTCHours(6, 30, 0, 0); return d; };
    const click = (t = customer) => request(app)
      .post(`/api/v1/transport-providers/${profile._id}/contact-click`).set('Authorization', `Bearer ${t}`);
    const inMinutes = (m) => new Date(Date.now() + m * 60 * 1000);
    const titles = () => sendPushNotification.mock.calls.map(c => c[1]);

    beforeEach(async () => {
      const user = await User.create({ name: 'Buyer', mobile: '9829099999', email: 'b@test.com', password: 'password123', role: 'customer', status: 'active' });
      customer = jwt.sign({ id: user._id, role: 'customer' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const saved = await request(app).post('/api/auth/fcm-token').set('Authorization', `Bearer ${token}`).send({ fcm_token: 'driver-phone' });
      expect(saved.status).toBe(200);
      await put({ status: 'available' });
    });

    it('asks once, half an hour after a customer calls', async () => {
      expect((await click()).status).toBe(200);
      await click();
      await sendDueReminders(inMinutes(10));
      expect(titles()).toEqual([]);
      await sendDueReminders(inMinutes(31));
      await sendDueReminders(inMinutes(32));
      expect(titles().filter(t => t === 'Did you get the booking?')).toHaveLength(1);
      expect(sendPushNotification.mock.calls[0][0]).toBe('driver-phone');
      expect(sendPushNotification.mock.calls[0][3].route).toBe('/home?tab=2');
      await click();
      await sendDueReminders(inMinutes(35));
      expect(titles().filter(t => t === 'Did you get the booking?')).toHaveLength(1);
    });

    it('does not ask when the driver already answered, but an automatic refresh is no answer', async () => {
      await click();
      await put({ status: 'available', auto: true });
      expect((await BusinessProfile.findById(profile._id).select('+live_call')).live_call.ask_at).toBeTruthy();
      await put({ status: 'on_trip', free_at: fromNow(2).toISOString() });
      await click();
      await sendDueReminders(inMinutes(40));
      expect(titles()).toEqual([]);
    });

    it('ignores the driver tapping their own number, and needs a sign-in', async () => {
      await click(token);
      await sendDueReminders(inMinutes(31));
      expect(titles()).toEqual([]);
      expect((await request(app).post(`/api/v1/transport-providers/${profile._id}/contact-click`)).status).toBe(401);
    });

    it('warns once before the status expires, never at night', async () => {
      const now = noon();
      const setAge = (minutes, at) => BusinessProfile.updateOne({ _id: profile._id },
        { live_status: { status: 'available', updated_at: new Date(at - minutes * 60000) } });
      await setAge(60, now);
      await sendDueReminders(now);
      expect(titles()).toEqual([]);
      await setAge(110, now);
      await sendDueReminders(now);
      await sendDueReminders(now);
      expect(titles()).toEqual(['Are you still free?']);
      const night = new Date(now); night.setUTCHours(18);
      await setAge(110, night);
      await sendDueReminders(night);
      expect(titles()).toHaveLength(1);
    });

    it('moves a push token to the user who signed in last on that phone', async () => {
      await request(app).post('/api/auth/fcm-token').set('Authorization', `Bearer ${customer}`).send({ fcm_token: 'driver-phone' });
      const holders = await User.find({ fcmToken: 'driver-phone' });
      expect(holders.map(u => u.name)).toEqual(['Buyer']);
    });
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

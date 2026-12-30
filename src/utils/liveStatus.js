// Live availability of a Local Transport driver, set by the driver and kept on
// BusinessProfile.live_status. A status is only trusted for a limited time.

// A part-loaded truck is moving, so its position goes out of date sooner.
const FRESH_MS = {
  available: 2 * 60 * 60 * 1000,
  space_available: 60 * 60 * 1000
};
const STALE_MS = 24 * 60 * 60 * 1000;

// Vehicle fields kept in step with the driver's status.
const VEHICLE_FIELDS = {
  available: { availability_status: 'available_now', is_active: true },
  space_available: { availability_status: 'available_now', is_active: true },
  on_trip: { availability_status: 'in_service', is_active: true },
  off_duty: { availability_status: 'unavailable', is_active: true }
};

/**
 * What customers may be told right now.
 * state: 'active' | 'space' | 'on_trip' | 'unconfirmed' | 'off_duty'
 * rank: list order, lowest first
 * coords: only for a driver who is active or has space, and shared a location
 */
const resolveLiveStatus = (live, vehicle = null, now = Date.now()) => {
  if (!live?.status) {
    // The driver has never set a status: respect an old vehicle switch that is off.
    const switchedOff = vehicle && vehicle.availability_status !== 'available_now';
    return switchedOff
      ? { state: 'off_duty', rank: 9, free_at: null, updated_at: null, coords: null }
      : { state: 'unconfirmed', rank: 3, free_at: null, updated_at: null, coords: null };
  }

  const updatedAt = live.updated_at ? new Date(live.updated_at) : new Date(0);
  const age = now - updatedAt.getTime();
  const base = { free_at: null, updated_at: updatedAt, coords: null };

  if (live.status === 'off_duty') return { ...base, state: 'off_duty', rank: 9 };

  if (live.status === 'on_trip' && live.free_at && new Date(live.free_at).getTime() > now) {
    return { ...base, state: 'on_trip', rank: 2, free_at: new Date(live.free_at) };
  }

  if (age <= FRESH_MS[live.status]) {
    const hasCoords = Number.isFinite(live.latitude) && Number.isFinite(live.longitude);
    return {
      ...base,
      state: live.status === 'space_available' ? 'space' : 'active',
      free_capacity_ton: live.free_capacity_ton ?? null,
      rank: 0,
      coords: hasCoords ? { latitude: live.latitude, longitude: live.longitude } : null
    };
  }

  return { ...base, state: 'unconfirmed', rank: age <= STALE_MS ? 1 : 3 };
};

const publicLiveStatus = ({ state, free_at, updated_at, free_capacity_ton = null }) =>
  ({ state, free_at, updated_at, free_capacity_ton });

// live_status to store when an older app version flips the vehicle switch.
const liveStatusFromVehicleSwitch = (availabilityStatus) => ({
  status: availabilityStatus === 'available_now' ? 'available' : 'off_duty',
  updated_at: new Date()
});

module.exports = {
  FRESH_MS,
  VEHICLE_FIELDS,
  resolveLiveStatus,
  publicLiveStatus,
  liveStatusFromVehicleSwitch
};

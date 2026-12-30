const mongoose = require('mongoose');
const BusinessProfile = require('../models/BusinessProfile');
const TransportVehicle = require('../models/TransportVehicle');
const TransportRoute = require('../models/TransportRoute');
const FreightRate = require('../models/FreightRate');
const VehicleType = require('../models/VehicleType');
const Location = require('../models/Location');
const BusinessFavorite = require('../models/BusinessFavorite');
const Inquiry = require('../models/Inquiry');
const QuoteRequest = require('../models/QuoteRequest');
const QuoteResponse = require('../models/QuoteResponse');
const { successResponse, errorResponse } = require('../utils/apiResponse');
const { getNationalOwnerContacts } = require('../utils/transportContacts');
const { resolveLiveStatus, publicLiveStatus } = require('../utils/liveStatus');
const { getCityCenter } = require('../utils/cityCenters');
const { scheduleBookingQuestion } = require('../services/liveStatusReminders');

const isOwnerDesignation = (designation = '') =>
  /owner|director|proprietor|partner|founder|\bmd\b|\bceo\b/i.test(String(designation));

// Helper to sanitize phone for WhatsApp link
const formatWhatsAppUrl = (phone) => {
  if (!phone) return null;
  const cleaned = phone.replace(/[^0-9]/g, '');
  if (!cleaned) return null;
  const withCountryCode = cleaned.startsWith('91') ? cleaned : (cleaned.length === 10 ? `91${cleaned}` : cleaned);
  return `https://wa.me/${withCountryCode}`;
};

// ==========================================
// 1. NATIONAL TRANSPORT — ALL TRANSPORT
// ==========================================
// GET /api/v1/transports/national
exports.getNationalTransports = async (req, res, next) => {
  try {
    const {
      search,
      vehicle_type,
      origin_city_id,
      destination_city_id,
      permit_type,
      verified,
      available,
      page = 1,
      per_page = 20,
      sort_by = 'createdAt',
      sort_order = 'desc'
    } = req.query;

    const limit = parseInt(per_page);
    const skip = (parseInt(page) - 1) * limit;

    let query = {
      business_type: 'transport_national',
      transport_category: { $in: ['national', 'both'] },
      status: 'active'
    };

    if (verified === 'true') {
      query.$or = [{ is_verified: true }, { verification_status: 'approved' }];
    } else if (verified === 'false') {
      query.is_verified = false;
      query.verification_status = { $ne: 'approved' };
    }

    if (search) {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { company_name: { $regex: new RegExp(search, 'i') } },
          { company_details: { $regex: new RegExp(search, 'i') } },
          { fleet_summary: { $regex: new RegExp(search, 'i') } },
          { 'address.district': { $regex: new RegExp(search, 'i') } },
          { 'address.state': { $regex: new RegExp(search, 'i') } }
        ]
      });
    }

    if (permit_type === 'all_india') {
      query.has_all_india_permit = true;
    }

    // Vehicle type filter
    if (vehicle_type) {
      let vType = await VehicleType.findOne({
        $or: [
          { slug: vehicle_type.toLowerCase() },
          { name: { $regex: new RegExp(vehicle_type, 'i') } }
        ]
      });
      if (vType) {
        // Find providers that have this vehicle in fleet
        const providerIds = await TransportVehicle.distinct('providerId', {
          vehicleTypeId: vType._id,
          is_active: true
        });
        query._id = { $in: providerIds };
      }
    }

    // Route / Origin / Destination filter
    if (origin_city_id || destination_city_id) {
      let routeQuery = { is_active: true };
      if (origin_city_id) routeQuery.origin_city_id = origin_city_id;
      if (destination_city_id) routeQuery.destination_city_id = destination_city_id;
      
      const routeProviderIds = await TransportRoute.distinct('providerId', routeQuery);
      if (query._id) {
        query._id = { $in: query._id.$in.filter(id => routeProviderIds.some(rId => rId.equals(id))) };
      } else {
        query._id = { $in: routeProviderIds };
      }
    }

    const sortOptions = {};
    if (sort_by === 'rating') sortOptions.rating = sort_order === 'asc' ? 1 : -1;
    else if (sort_by === 'name') sortOptions.company_name = sort_order === 'asc' ? 1 : -1;
    else sortOptions.createdAt = sort_order === 'asc' ? 1 : -1;

    const total = await BusinessProfile.countDocuments(query);
    const providers = await BusinessProfile.find(query)
      .sort(sortOptions)
      .skip(skip)
      .limit(limit)
      .lean();

    // Enrich with fleet count and contact actions
    const items = await Promise.all(providers.map(async (p) => {
      const vehicleCount = await TransportVehicle.countDocuments({ providerId: p._id, is_active: true });
      const availableCount = await TransportVehicle.countDocuments({ providerId: p._id, is_active: true, availability_status: 'available_now' });
      const routesCount = await TransportRoute.countDocuments({ providerId: p._id, is_active: true });
      
      const primaryContactPhone = p.owners?.[0]?.phone || null;
      const primaryContactWhatsapp = p.owners?.[0]?.whatsapp || primaryContactPhone;

      const unifiedCoverImages = p.cover_image ? [p.cover_image] : (p.cover_images || []);
      if (Array.isArray(p.cover_images)) {
        p.cover_images.forEach(img => {
          if (img && !unifiedCoverImages.includes(img)) unifiedCoverImages.push(img);
        });
      }

      return {
        id: p._id,
        company_name: p.company_name,
        logo: p.logo || null,
        cover_image: p.cover_image || unifiedCoverImages[0] || null,
        cover_images: unifiedCoverImages,
        gallery_photos: p.gallery_photos || [],
        gallery_videos: p.gallery_videos || [],
        is_verified: p.is_verified || p.verification_status === 'approved',
        verification_status: p.verification_status,
        transport_category: p.transport_category,
        fleet_description: p.fleet_summary || `${vehicleCount} commercial transport vehicles`,
        speciality: p.speciality || '',
        vehicle_count: vehicleCount,
        available_vehicle_count: availableCount,
        has_all_india_permit: p.has_all_india_permit,
        has_national_coverage: p.has_national_coverage,
        location: {
          city: p.address?.district,
          state: p.address?.state,
          area: p.address?.area,
          address: p.address?.full_address || p.address?.area || ''
        },
        supported_routes_count: routesCount,
        rating: p.rating || 0,
        review_count: p.review_count || 0,
        contact_actions: {
          phone: primaryContactPhone,
          whatsapp: primaryContactWhatsapp,
          whatsapp_url: formatWhatsAppUrl(primaryContactWhatsapp)
        }
      };
    }));

    return res.status(200).json({
      success: true,
      message: 'National transport providers retrieved successfully.',
      data: items,
      meta: {
        current_page: parseInt(page),
        per_page: limit,
        total,
        last_page: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    next(err);
  }
};

// Helper: build district lookup maps from Location states
const loadDistrictIndex = async () => {
  const states = await Location.find({}, { name: 1, districts: 1 }).lean();
  const byId = new Map();
  const byStateAndName = new Map();
  const byName = new Map();
  for (const s of states) {
    const stateName = (s.name || '').trim();
    const stateKey = stateName.toLowerCase();
    for (const d of (s.districts || [])) {
      const id = d._id?.toString();
      const cityName = (d.name || '').trim();
      const cityKey = cityName.toLowerCase();
      if (!id || !cityName) continue;
      const entry = { city_id: id, city_name: cityName, state_name: stateName };
      byId.set(id, entry);
      byStateAndName.set(`${stateKey}::${cityKey}`, entry);
      if (!byName.has(cityKey)) byName.set(cityKey, entry);
    }
  }
  return { byId, byStateAndName, byName };
};

const normalizeLocName = (value) => {
  if (!value) return '';
  const v = value.toString().trim();
  if (!v || v.toLowerCase() === 'all districts') return '';
  return v.toLowerCase();
};

const matchesCityEntry = (target, districtName, stateName) => {
  const tCity = normalizeLocName(target.city_name);
  const tState = normalizeLocName(target.state_name);
  const dCity = normalizeLocName(districtName);
  const dState = normalizeLocName(stateName);
  if (!dCity) return false;
  const cityMatch = dCity === tCity || dCity.includes(tCity) || tCity.includes(dCity);
  if (!cityMatch) return false;
  if (tState && dState && dState !== tState) return false;
  return true;
};

// ==========================================
// 2. NATIONAL TRANSPORT — AREA WISE & DESTINATIONS
// ==========================================
// GET /api/v1/transports/national/destinations?origin_city_id=...
exports.getNationalDestinations = async (req, res, next) => {
  try {
    const { origin_city_id } = req.query;
    if (!origin_city_id) {
      return errorResponse(res, 'origin_city_id is required', null, 400);
    }

    const districtIndex = await loadDistrictIndex();
    const originEntry = districtIndex.byId.get(origin_city_id.toString()) || null;

    // 1. Routes where origin matches directly OR reverse direction if bidirectional
    const routes = await TransportRoute.find({
      is_active: true,
      $or: [
        { origin_city_id: origin_city_id },
        { destination_city_id: origin_city_id, directionality: 'bidirectional' }
      ]
    }).lean();

    // Map destKey -> { city_id, city_name, state_name, providerIds: Set }
    const destinationsMap = new Map();
    const addDestination = (destId, destName, destState, providerId) => {
      if (!destName || !providerId) return;
      const key = destId || `${(destState || '').toLowerCase()}::${destName.toLowerCase()}`;
      if (!destinationsMap.has(key)) {
        destinationsMap.set(key, {
          city_id: destId || key,
          city_name: destName,
          state_name: destState || '',
          providerIds: new Set([providerId.toString()])
        });
      } else {
        destinationsMap.get(key).providerIds.add(providerId.toString());
      }
    };

    for (const r of routes) {
      const isOrigin = r.origin_city_id.toString() === origin_city_id.toString();
      const destId = isOrigin ? r.destination_city_id.toString() : r.origin_city_id.toString();
      const destName = isOrigin ? r.destination_city_name : r.origin_city_name;
      const destState = isOrigin ? r.destination_state_name : r.origin_state_name;
      addDestination(destId, destName, destState, r.providerId);
    }

    // 2. Also include active TransportVehicles with from/to route fields
    if (originEntry) {
      const vehicles = await TransportVehicle.find({
        is_active: true,
        $or: [
          { from_district: { $exists: true, $ne: '' } },
          { to_district: { $exists: true, $ne: '' } }
        ]
      }, { providerId: 1, from_state: 1, from_district: 1, to_state: 1, to_district: 1 }).lean();

      for (const v of vehicles) {
        const isFrom = matchesCityEntry(originEntry, v.from_district, v.from_state);
        const isTo = matchesCityEntry(originEntry, v.to_district, v.to_state);
        if (!isFrom && !isTo) continue;

        const targetDistrict = isFrom ? (v.to_district || '').trim() : (v.from_district || '').trim();
        const targetState = isFrom ? (v.to_state || '').trim() : (v.from_state || '').trim();
        if (!normalizeLocName(targetDistrict)) continue;

        const lookupKey = `${targetState.toLowerCase()}::${targetDistrict.toLowerCase()}`;
        const matchedLoc = districtIndex.byStateAndName.get(lookupKey)
          || districtIndex.byName.get(targetDistrict.toLowerCase())
          || null;

        addDestination(
          matchedLoc ? matchedLoc.city_id : null,
          matchedLoc ? matchedLoc.city_name : targetDistrict,
          matchedLoc ? matchedLoc.state_name : targetState,
          v.providerId
        );
      }
    }

    const destinations = Array.from(destinationsMap.values()).map(d => ({
      city_id: d.city_id,
      city_name: d.city_name,
      state_name: d.state_name,
      provider_count: d.providerIds.size
    }));

    return res.status(200).json({
      success: true,
      message: 'Supported destinations retrieved successfully.',
      data: destinations,
      meta: { total: destinations.length }
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transports/national/area-wise
exports.getNationalAreaWise = async (req, res, next) => {
  try {
    const {
      state_id,
      origin_city_id,
      destination_city_id,
      vehicle_type,
      page = 1,
      per_page = 20
    } = req.query;

    const limit = parseInt(per_page);
    const skip = (parseInt(page) - 1) * limit;

    let providerIds = new Set();
    let hasRouteQuery = false;

    if (origin_city_id && destination_city_id) {
      hasRouteQuery = true;
      const [routes, districtIndex] = await Promise.all([
        TransportRoute.find({
          is_active: true,
          $or: [
            { origin_city_id, destination_city_id },
            { origin_city_id: destination_city_id, destination_city_id: origin_city_id, directionality: 'bidirectional' }
          ]
        }).lean(),
        loadDistrictIndex()
      ]);

      routes.forEach(r => providerIds.add(r.providerId.toString()));

      const originEntry = districtIndex.byId.get(origin_city_id.toString());
      const destEntry = districtIndex.byId.get(destination_city_id.toString());
      if (originEntry && destEntry) {
        const vehicles = await TransportVehicle.find({
          is_active: true,
          $or: [
            { from_district: { $exists: true, $ne: '' } },
            { to_district: { $exists: true, $ne: '' } }
          ]
        }, { providerId: 1, from_state: 1, from_district: 1, to_state: 1, to_district: 1 }).lean();

        for (const v of vehicles) {
          const forwardMatch = matchesCityEntry(originEntry, v.from_district, v.from_state)
            && matchesCityEntry(destEntry, v.to_district, v.to_state);
          const reverseMatch = matchesCityEntry(destEntry, v.from_district, v.from_state)
            && matchesCityEntry(originEntry, v.to_district, v.to_state);
          if (forwardMatch || reverseMatch) {
            providerIds.add(v.providerId.toString());
          }
        }
      }
    } else if (origin_city_id) {
      hasRouteQuery = true;
      const [routes, districtIndex] = await Promise.all([
        TransportRoute.find({
          is_active: true,
          $or: [
            { origin_city_id },
            { destination_city_id: origin_city_id, directionality: 'bidirectional' }
          ]
        }).lean(),
        loadDistrictIndex()
      ]);

      routes.forEach(r => providerIds.add(r.providerId.toString()));

      const originEntry = districtIndex.byId.get(origin_city_id.toString());
      if (originEntry) {
        const vehicles = await TransportVehicle.find({
          is_active: true,
          $or: [
            { from_district: { $exists: true, $ne: '' } },
            { to_district: { $exists: true, $ne: '' } }
          ]
        }, { providerId: 1, from_state: 1, from_district: 1, to_state: 1, to_district: 1 }).lean();

        for (const v of vehicles) {
          if (
            matchesCityEntry(originEntry, v.from_district, v.from_state)
            || matchesCityEntry(originEntry, v.to_district, v.to_state)
          ) {
            providerIds.add(v.providerId.toString());
          }
        }
      }
    }

    let query = {
      business_type: 'transport_national',
      transport_category: { $in: ['national', 'both'] },
      status: 'active'
    };

    if (hasRouteQuery) {
      query._id = { $in: Array.from(providerIds) };
    } else if (state_id) {
      const state = await Location.findById(state_id).lean();
      if (state) {
        query['address.state'] = { $regex: new RegExp(`^${state.name}$`, 'i') };
      }
    }

    const total = await BusinessProfile.countDocuments(query);
    const providers = await BusinessProfile.find(query)
      .skip(skip)
      .limit(limit)
      .lean();

    const items = providers.map(p => {
      const unifiedCoverImages = p.cover_image ? [p.cover_image] : (p.cover_images || []);
      if (Array.isArray(p.cover_images)) {
        p.cover_images.forEach(img => {
          if (img && !unifiedCoverImages.includes(img)) unifiedCoverImages.push(img);
        });
      }

      return {
        id: p._id,
        company_name: p.company_name,
        logo: p.logo || null,
        cover_image: p.cover_image || unifiedCoverImages[0] || null,
        cover_images: unifiedCoverImages,
        gallery_photos: p.gallery_photos || [],
        gallery_videos: p.gallery_videos || [],
        is_verified: p.is_verified || p.verification_status === 'approved',
        location: {
          city: p.address?.district,
          state: p.address?.state,
          area: p.address?.area,
          address: p.address?.full_address || p.address?.area || ''
        },
        fleet_summary: p.fleet_summary,
        speciality: p.speciality || '',
        has_all_india_permit: p.has_all_india_permit,
        contact_actions: {
          phone: p.owners?.[0]?.phone || null,
          whatsapp: p.owners?.[0]?.whatsapp || p.owners?.[0]?.phone || null,
          whatsapp_url: formatWhatsAppUrl(p.owners?.[0]?.whatsapp || p.owners?.[0]?.phone)
        }
      };
    });

    return res.status(200).json({
      success: true,
      message: 'Area-wise transport providers retrieved successfully.',
      data: items,
      meta: {
        current_page: parseInt(page),
        per_page: limit,
        total,
        last_page: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transports/national/routes
exports.getNationalRoutes = async (req, res, next) => {
  try {
    const { origin_city_id, destination_city_id, provider_id, direct_only } = req.query;
    let query = { is_active: true };

    if (provider_id) query.providerId = provider_id;
    if (direct_only === 'true') query.direct_route_only = true;

    if (origin_city_id && destination_city_id) {
      query.$or = [
        { origin_city_id, destination_city_id },
        { origin_city_id: destination_city_id, destination_city_id: origin_city_id, directionality: 'bidirectional' }
      ];
    } else if (origin_city_id) {
      query.$or = [
        { origin_city_id },
        { destination_city_id: origin_city_id, directionality: 'bidirectional' }
      ];
    }

    const routes = await TransportRoute.find(query)
      .populate('providerId', 'company_name is_verified verification_status owners address')
      .lean();

    const formatted = routes.map(r => ({
      id: r._id,
      provider: {
        id: r.providerId?._id,
        name: r.providerId?.company_name,
        is_verified: r.providerId?.is_verified || r.providerId?.verification_status === 'approved',
        phone: r.providerId?.owners?.[0]?.phone,
        whatsapp: r.providerId?.owners?.[0]?.whatsapp || r.providerId?.owners?.[0]?.phone,
        whatsapp_url: formatWhatsAppUrl(r.providerId?.owners?.[0]?.whatsapp || r.providerId?.owners?.[0]?.phone)
      },
      origin: {
        city_id: r.origin_city_id,
        city: r.origin_city_name,
        state: r.origin_state_name
      },
      destination: {
        city_id: r.destination_city_id,
        city: r.destination_city_name,
        state: r.destination_state_name
      },
      route_type: r.route_type,
      directionality: r.directionality,
      direct_route_only: r.direct_route_only,
      estimated_transit_days: r.estimated_transit_days,
      freight_rate: r.default_freight_rate,
      rate_unit: r.rate_unit
    }));

    return res.status(200).json({
      success: true,
      message: 'Transport routes retrieved successfully.',
      data: formatted
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transports/national/routes/:route_id
exports.getNationalRouteById = async (req, res, next) => {
  try {
    const route = await TransportRoute.findById(req.params.route_id)
      .populate('providerId', 'company_name is_verified verification_status owners address working_hours')
      .lean();

    if (!route) {
      return errorResponse(res, 'Transport route not found', null, 404);
    }

    return res.status(200).json({
      success: true,
      message: 'Route details retrieved successfully.',
      data: {
        id: route._id,
        provider: {
          id: route.providerId?._id,
          name: route.providerId?.company_name,
          is_verified: route.providerId?.is_verified || route.providerId?.verification_status === 'approved',
          phone: route.providerId?.owners?.[0]?.phone,
          whatsapp: route.providerId?.owners?.[0]?.whatsapp || route.providerId?.owners?.[0]?.phone,
          whatsapp_url: formatWhatsAppUrl(route.providerId?.owners?.[0]?.whatsapp || route.providerId?.owners?.[0]?.phone)
        },
        origin: {
          city_id: route.origin_city_id,
          city: route.origin_city_name,
          state: route.origin_state_name
        },
        destination: {
          city_id: route.destination_city_id,
          city: route.destination_city_name,
          state: route.destination_state_name
        },
        directionality: route.directionality,
        direct_route_only: route.direct_route_only,
        estimated_transit_days: route.estimated_transit_days,
        freight_rate: route.default_freight_rate,
        rate_unit: route.rate_unit
      }
    });
  } catch (err) {
    next(err);
  }
};

// ==========================================
// 3. LOCAL TRANSPORT — NEARBY DISCOVERY
// ==========================================
// Haversine formula distance calculation in KM
const calculateHaversineDistanceKm = (lat1, lon1, lat2, lon2) => {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return parseFloat((R * c).toFixed(1));
};

// GET /api/v1/transports/local/nearby
exports.getLocalNearby = async (req, res, next) => {
  try {
    const {
      latitude,
      longitude,
      radius_km = 50,
      city_id,
      vehicle_type,
      availability,
      capacity_min,
      capacity_max,
      page = 1,
      per_page = 20
    } = req.query;

    const limit = parseInt(per_page);
    const skip = (parseInt(page) - 1) * limit;
    const radiusNum = parseFloat(radius_km);

    const vehicleQuery = { service_type: { $in: ['local', 'both'] } };

    if (capacity_min) {
      vehicleQuery.payload_capacity = { ...vehicleQuery.payload_capacity, $gte: parseFloat(capacity_min) };
    }
    if (capacity_max) {
      vehicleQuery.payload_capacity = { ...vehicleQuery.payload_capacity, $lte: parseFloat(capacity_max) };
    }

    if (vehicle_type) {
      let vType = await VehicleType.findOne({
        $or: [
          { slug: vehicle_type.toLowerCase() },
          { name: { $regex: new RegExp(vehicle_type, 'i') } }
        ]
      });
      if (vType) {
        vehicleQuery.vehicleTypeId = vType._id;
      }
    }

    let parsedLat = parseFloat(latitude);
    let parsedLon = parseFloat(longitude);
    let hasCoords = !isNaN(parsedLat) && !isNaN(parsedLon);

    const stripLargeBase64 = (val) =>
      typeof val === 'string' && val.startsWith('data:image/') && val.length > 10000
        ? null
        : val;

    let distName = null;
    if (city_id) {
      const locWithDist = await Location.findOne({ 'districts._id': city_id }).lean();
      distName = locWithDist?.districts?.find(d => d._id.toString() === city_id.toString())?.name || null;
    }

    // Search around the customer, unless they picked a city they are not near.
    const distanceBetween = (a, b) =>
      calculateHaversineDistanceKm(a.latitude, a.longitude, b.latitude, b.longitude);
    const customer = hasCoords ? { latitude: parsedLat, longitude: parsedLon } : null;
    const cityCenter = getCityCenter(distName);
    const fromCustomer = !!customer &&
      (!distName || (!!cityCenter && distanceBetween(customer, cityCenter) <= radiusNum));
    const center = fromCustomer ? customer : cityCenter;

    const providerFields = 'business_type status company_name logo cover_image is_verified verification_status owners address live_status';
    const [matchedVehicles, listedVehicles, localProfiles] = await Promise.all([
      TransportVehicle.find(vehicleQuery)
        .populate('providerId', providerFields)
        .populate('vehicleTypeId', 'name configuration icon')
        .lean(),
      // Providers with a vehicle that this search filtered out must not reappear without it.
      // An inactive vehicle still marked available was deleted, so it does not count.
      TransportVehicle.distinct('providerId', {
        $or: [{ is_active: true }, { availability_status: { $ne: 'available_now' } }]
      }),
      BusinessProfile.find({ business_type: 'transport_local', status: 'active' })
        .select('+live_status')
        .lean()
    ]);

    const inSelectedCity = (...names) =>
      names.some(name => (name || '').toLowerCase().includes(distName.toLowerCase()));

    // Availability, distance and position filtering shared by both kinds of result.
    // Returns null when the driver must not be listed.
    const describe = (provider, vehicle = null) => {
      const live = resolveLiveStatus(provider.live_status, vehicle);
      if (live.state === 'off_duty') return null;

      // A driver who shared a position is listed where the truck is now, wherever
      // they registered. Everyone else is listed by registered city, without km.
      const distance = center && live.coords ? distanceBetween(center, live.coords) : null;
      if (distance != null) {
        if (distance > radiusNum) return null;
      } else if (distName) {
        if (!inSelectedCity(vehicle?.city_name, provider.address?.district)) return null;
      } else if (center) {
        const { latitude: baseLat, longitude: baseLon, district } = provider.address || {};
        const base = baseLat != null && baseLon != null
          ? { latitude: Number(baseLat), longitude: Number(baseLon) }
          : getCityCenter(district);
        if (!base || distanceBetween(center, base) > radiusNum) return null;
      }

      const onTrip = live.state === 'on_trip';
      return {
        rank: distance != null ? -1 : live.rank,
        fields: {
          // true: the truck itself is within the radius right now
          is_nearby: distance != null,
          // 'unconfirmed' stays 'available_now' here so older app versions still list it
          availability_status: onTrip ? 'in_service' : 'available_now',
          expected_availability_time: onTrip
            ? 'On trip'
            : (live.state === 'active' || live.state === 'space' ? 'Available now' : 'Call to confirm'),
          live_status: publicLiveStatus(live),
          distance_km: distance
        }
      };
    };

    const results = [];

    for (const v of matchedVehicles) {
      const provider = v.providerId;
      if (!provider || provider.status !== 'active') continue;
      if (!v.is_active && v.availability_status === 'available_now') continue;
      const described = describe(provider, v);
      if (!described) continue;

      const driverPhone = v.driver_phone || provider.owners?.[0]?.phone || null;
      // Mask registration number for public privacy
      const maskedReg = v.registration_number ? v.registration_number.replace(/^([A-Z0-9]{4}).*([A-Z0-9]{2})$/, '$1****$2') : 'RJ14****01';

      results.push({
        rank: described.rank,
        item: {
          id: v._id,
          vehicle_id: v._id,
          provider_id: provider._id,
          provider_logo: stripLargeBase64(provider.logo || null),
          driver_name: v.driver_name || provider.company_name || 'Verified Driver',
          provider_name: provider.company_name || 'Local Transport Service',
          vehicle_type: v.vehicleTypeId?.name || v.vehicle_name || 'Local Truck',
          configuration: v.vehicleTypeId?.configuration || 'Commercial',
          registration_number_masked: maskedReg,
          payload_capacity: v.payload_capacity,
          capacity_unit: v.capacity_unit,
          city: v.city_name || provider.address?.district,
          state: v.state_name || provider.address?.state,
          image: stripLargeBase64(v.images?.[0] || provider.logo || null),
          is_verified: provider.is_verified || provider.verification_status === 'approved',
          contact_actions: {
            phone: driverPhone,
            whatsapp: driverPhone,
            whatsapp_url: formatWhatsAppUrl(driverPhone)
          },
          ...described.fields
        }
      });
    }

    // Also include active transport_local BusinessProfiles that have no TransportVehicle yet
    const providersWithVehicle = new Set(listedVehicles.map(id => String(id)));
    for (const p of localProfiles) {
      if (providersWithVehicle.has(p._id.toString())) continue;
      const described = describe(p);
      if (!described) continue;

      const phone = p.owners?.[0]?.phone || null;
      const whatsapp = p.owners?.[0]?.whatsapp || phone;
      const maskedReg = p.vehicle_number
        ? p.vehicle_number.replace(/^([A-Z0-9]{4}).*([A-Z0-9]{2})$/, '$1****$2')
        : '';
      results.push({
        rank: described.rank,
        item: {
          id: p._id,
          vehicle_id: null,
          provider_id: p._id,
          provider_logo: stripLargeBase64(p.logo || null),
          driver_name: p.company_name || 'Local Transport',
          provider_name: p.company_name || 'Local Transport',
          vehicle_type: p.vehicle_name || p.vehicle_type || 'Local Transport',
          configuration: 'Local Service',
          registration_number_masked: maskedReg,
          payload_capacity: p.weight_capacity_ton || 0,
          capacity_unit: 'Ton',
          city: p.address?.district || '',
          state: p.address?.state || '',
          image: stripLargeBase64(p.cover_image || p.logo || null),
          is_verified: p.is_verified || p.verification_status === 'approved',
          contact_actions: {
            phone,
            whatsapp,
            whatsapp_url: formatWhatsAppUrl(whatsapp)
          },
          ...described.fields
        }
      });
    }

    // Nearby trucks first (nearest first), then other active drivers, unconfirmed, on trip, and long-silent ones
    results.sort((x, y) =>
      x.rank - y.rank ||
      (x.item.distance_km ?? Infinity) - (y.item.distance_km ?? Infinity) || 0
    );

    const allItems = results
      .map(r => r.item)
      .filter(i => !availability || availability === 'all' || i.availability_status === availability);
    const total = allItems.length;
    const items = allItems.slice(skip, skip + limit);

    return res.status(200).json({
      success: true,
      message: 'Nearby local transport vehicles retrieved successfully.',
      data: items,
      meta: {
        current_page: parseInt(page),
        per_page: limit,
        total,
        last_page: Math.ceil(total / limit) || 1,
        radius_km: radiusNum,
        // What distance_km is measured from: the customer, or the centre of the chosen city
        measured_from: center ? (fromCustomer ? 'customer' : 'city') : null,
        center_coords: center
      }
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/transport-providers/:provider_id/contact-click
// A customer tapped Call or WhatsApp: later, ask the driver whether it became a booking.
exports.recordLocalContact = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.provider_id)) {
      return errorResponse(res, 'Transport provider not found', null, 404);
    }
    await scheduleBookingQuestion(req.params.provider_id, req.user.id);
    return successResponse(res, 'Contact recorded');
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transports/local/vehicles/:vehicle_id
exports.getLocalVehicleById = async (req, res, next) => {
  try {
    const vehicle = await TransportVehicle.findById(req.params.vehicle_id)
      .populate('providerId', 'company_name is_verified verification_status owners address')
      .populate('vehicleTypeId', 'name configuration icon description')
      .lean();

    if (!vehicle) {
      return errorResponse(res, 'Vehicle not found', null, 404);
    }

    const driverPhone = vehicle.driver_phone || vehicle.providerId?.owners?.[0]?.phone || null;
    const maskedReg = vehicle.registration_number ? vehicle.registration_number.replace(/^([A-Z0-9]{4}).*([A-Z0-9]{2})$/, '$1****$2') : 'RJ14****01';

    return res.status(200).json({
      success: true,
      message: 'Vehicle details retrieved successfully.',
      data: {
        id: vehicle._id,
        driver_name: vehicle.driver_name,
        provider: {
          id: vehicle.providerId?._id,
          name: vehicle.providerId?.company_name,
          is_verified: vehicle.providerId?.is_verified || vehicle.providerId?.verification_status === 'approved'
        },
        vehicle_type: vehicle.vehicleTypeId?.name,
        configuration: vehicle.vehicleTypeId?.configuration,
        registration_number_masked: maskedReg,
        payload_capacity: vehicle.payload_capacity,
        capacity_unit: vehicle.capacity_unit,
        permit_type: vehicle.permit_type,
        availability_status: vehicle.availability_status,
        expected_availability_time: vehicle.expected_available_time,
        images: vehicle.images,
        city: vehicle.city_name || vehicle.providerId?.address?.district,
        state: vehicle.state_name || vehicle.providerId?.address?.state,
        contact_actions: {
          phone: driverPhone,
          whatsapp: driverPhone,
          whatsapp_url: formatWhatsAppUrl(driverPhone)
        }
      }
    });
  } catch (err) {
    next(err);
  }
};

// ==========================================
// 4. TRANSPORT PROVIDER PROFILE
// ==========================================
// GET /api/v1/transport-providers/:provider_id
exports.getProviderProfile = async (req, res, next) => {
  try {
    const { provider_id } = req.params;

    const provider = await BusinessProfile.findOne({
      _id: provider_id,
      business_type: { $in: ['transport_national', 'transport_local'] },
      status: 'active'
    }).select('+live_status').lean();

    if (!provider) {
      return errorResponse(res, 'Transport provider not found', null, 404);
    }

    const isOwner = req.user && req.user.id === provider.userId.toString();
    const isAdmin = req.user && req.user.role === 'admin';
    const isNational = provider.business_type === 'transport_national';

    // 1. Fleet information (fetched first so driver contacts can be derived)
    const vehicles = await TransportVehicle.find({ providerId: provider._id, is_active: true })
      .populate('vehicleTypeId', 'name configuration icon')
      .lean();

    // 2. Authorized Contacts — National shows the owners; Local shows driver details
    //    instead of owner names on public/customer views
    let contacts;
    if (isNational) {
      contacts = getNationalOwnerContacts(provider).map(o => ({
        name: o.name,
        designation: o.designation,
        phone: o.phone,
        whatsapp: o.whatsapp,
        whatsapp_url: formatWhatsAppUrl(o.whatsapp),
        photo: o.photo
      }));
    } else if (isOwner || isAdmin) {
      contacts = (provider.owners || []).map(o => ({
        name: o.name,
        designation: o.designation || 'Driver',
        phone: o.phone,
        whatsapp: o.whatsapp || o.phone,
        whatsapp_url: formatWhatsAppUrl(o.whatsapp || o.phone),
        photo: o.photo || null
      }));
    } else {
      const seenDrivers = new Set();
      const driverContacts = [];

      // Priority 1: Drivers attached to active vehicles
      for (const v of vehicles) {
        const dName = (v.driver_name || '').trim();
        const dPhone = (v.driver_phone || '').trim();
        if (!dName) continue;
        const key = `${dName.toLowerCase()}::${dPhone}`;
        if (seenDrivers.has(key)) continue;
        seenDrivers.add(key);
        const resolvedPhone = dPhone || provider.owners?.[0]?.phone || null;
        const resolvedWa = dPhone || provider.owners?.[0]?.whatsapp || resolvedPhone;
        driverContacts.push({
          name: dName,
          designation: 'Driver',
          phone: resolvedPhone,
          whatsapp: resolvedWa,
          whatsapp_url: formatWhatsAppUrl(resolvedWa),
          photo: null
        });
      }

      // Priority 2: Driver/non-owner contacts saved in profile contacts
      for (const o of (provider.owners || [])) {
        const oName = (o.name || '').trim();
        const oPhone = (o.phone || '').trim();
        if (!oName || isOwnerDesignation(o.designation)) continue;
        const key = `${oName.toLowerCase()}::${oPhone}`;
        if (seenDrivers.has(key)) continue;
        seenDrivers.add(key);
        driverContacts.push({
          name: oName,
          designation: o.designation || 'Driver',
          phone: o.phone,
          whatsapp: o.whatsapp || o.phone,
          whatsapp_url: formatWhatsAppUrl(o.whatsapp || o.phone),
          photo: o.photo || null
        });
      }

      // Fallback: Never leak owner name, but preserve phone/WhatsApp reachability
      if (driverContacts.length === 0 && (provider.owners?.length > 0 || provider.phone)) {
        const fallbackPhone = provider.owners?.[0]?.phone || provider.phone || null;
        const fallbackWhatsapp = provider.owners?.[0]?.whatsapp || fallbackPhone;
        driverContacts.push({
          name: 'Driver Contact',
          designation: 'Driver',
          phone: fallbackPhone,
          whatsapp: fallbackWhatsapp,
          whatsapp_url: formatWhatsAppUrl(fallbackWhatsapp),
          photo: null
        });
      }

      contacts = driverContacts;
    }

    const fleet = vehicles.map(v => ({
      id: v._id,
      vehicle_type: v.vehicleTypeId?.name || v.vehicle_name,
      configuration: v.vehicleTypeId?.configuration,
      payload_capacity: v.payload_capacity,
      capacity_unit: v.capacity_unit,
      permit_type: v.permit_type,
      availability_status: v.availability_status,
      expected_availability_time: v.expected_available_time,
      registration_number_masked: isOwner || isAdmin ? v.registration_number : v.registration_number.replace(/^([A-Z0-9]{4}).*([A-Z0-9]{2})$/, '$1****$2'),
      image: v.images?.[0] || null,
      driver_name: isNational ? null : (v.driver_name || null),
      driver_phone: isNational ? null : (v.driver_phone || null),
      from_state: v.from_state || null,
      from_district: v.from_district || null,
      to_state: v.to_state || null,
      to_district: v.to_district || null,
      price_per_ton: v.price_per_ton ?? null
    }));

    // 3. Supported Routes
    const routes = await TransportRoute.find({ providerId: provider._id, is_active: true }).lean();
    const formattedRoutes = routes.map(r => ({
      id: r._id,
      origin: `${r.origin_city_name}, ${r.origin_state_name}`,
      destination: `${r.destination_city_name}, ${r.destination_state_name}`,
      route_type: r.route_type,
      directionality: r.directionality,
      direct_route_only: r.direct_route_only,
      freight_rate: r.default_freight_rate,
      rate_unit: r.rate_unit
    }));

    // 4. Active Freight Rates
    const freightRates = await FreightRate.find({ providerId: provider._id, status: 'active' })
      .populate('vehicleTypeId', 'name')
      .lean();

    const formattedRates = freightRates.map(fr => ({
      id: fr._id,
      vehicle_type: fr.vehicleTypeId?.name || 'All Vehicles',
      origin: fr.origin_city_name || 'Operational Area',
      destination: fr.destination_city_name || 'All Covered Hubs',
      pricing_model: fr.pricing_model,
      amount: fr.amount,
      currency: fr.currency,
      unit: fr.unit,
      minimum_charge: fr.minimum_charge,
      additional_charges: fr.additional_charges
    }));

    // Check if current user favorited this provider
    let isFavorited = false;
    if (req.user) {
      const fav = await BusinessFavorite.findOne({ userId: req.user.id, businessId: provider._id });
      isFavorited = !!fav;
    }

    const unifiedCoverImages = provider.cover_image ? [provider.cover_image] : (provider.cover_images || []);
    if (Array.isArray(provider.cover_images)) {
      provider.cover_images.forEach(img => {
        if (img && !unifiedCoverImages.includes(img)) unifiedCoverImages.push(img);
      });
    }

    const profileData = {
      id: provider._id,
      company: {
        name: provider.company_name,
        email: provider.email || null,
        website: provider.website || null,
        logo: provider.logo || null,
        cover_image: provider.cover_image || unifiedCoverImages[0] || null,
        cover_images: unifiedCoverImages,
        gallery: provider.gallery_photos || provider.gallery || [],
        gallery_photos: provider.gallery_photos || [],
        gallery_videos: provider.gallery_videos || [],
        description: provider.company_details,
        established_year: provider.established_year,
        provider_type: provider.business_type,
        transport_category: provider.transport_category,
        is_verified: provider.is_verified || provider.verification_status === 'approved',
        verification_status: provider.verification_status,
        rating: provider.rating || 0,
        review_count: provider.review_count || 0,
        is_favorited: isFavorited
      },
      contacts,
      live_status: isNational
        ? null
        : publicLiveStatus(resolveLiveStatus(provider.live_status, vehicles[0])),
      business_details: {
        registered_address: isOwner || isAdmin ? provider.address?.full_address : provider.address?.area,
        city: provider.address?.district,
        state: provider.address?.state,
        working_hours: provider.working_hours,
        gstin: isOwner || isAdmin ? provider.gst_number : (provider.gst_number ? `${provider.gst_number.substring(0, 4)}XXXX${provider.gst_number.substring(12)}` : null),
        google_map_location: provider.address?.google_map_location || null
      },
      service_coverage: {
        has_national_coverage: provider.has_national_coverage,
        has_all_india_permit: provider.has_all_india_permit,
        operational_states: provider.operational_states || [],
        operational_cities: provider.operational_cities || [],
        routes: formattedRoutes
      },
      fleet,
      freight_rates: formattedRates
    };

    return res.status(200).json({
      success: true,
      message: 'Transport provider profile retrieved successfully.',
      data: profileData
    });
  } catch (err) {
    next(err);
  }
};

// ==========================================
// 5. FREIGHT RATES PUBLIC RETRIEVAL
// ==========================================
// GET /api/v1/transport-providers/:provider_id/freight-rates
exports.getProviderFreightRates = async (req, res, next) => {
  try {
    const { provider_id } = req.params;
    const rates = await FreightRate.find({ providerId: provider_id, status: 'active' })
      .populate('vehicleTypeId', 'name configuration')
      .populate('routeId', 'origin_city_name destination_city_name directionality')
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: 'Freight rates retrieved successfully.',
      data: rates
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/freight-rates/:rate_id
exports.getFreightRateById = async (req, res, next) => {
  try {
    const rate = await FreightRate.findById(req.params.rate_id)
      .populate('providerId', 'company_name is_verified')
      .populate('vehicleTypeId', 'name')
      .lean();

    if (!rate) {
      return errorResponse(res, 'Freight rate not found', null, 404);
    }

    return res.status(200).json({
      success: true,
      message: 'Freight rate details retrieved successfully.',
      data: rate
    });
  } catch (err) {
    next(err);
  }
};

// ==========================================
// 6. TRANSPORT INQUIRIES
// ==========================================
// POST /api/v1/transport-inquiries
exports.createTransportInquiry = async (req, res, next) => {
  try {
    const {
      provider_id,
      full_name,
      phone,
      email,
      city,
      origin_location,
      destination_location,
      transport_type = 'national',
      vehicle_type,
      vehicle_quantity = 1,
      cargo_type,
      cargo_weight,
      quantity_unit = 'tons',
      pickup_date,
      expected_delivery_date,
      special_handling,
      additional_notes,
      attachments = []
    } = req.body;

    if (!provider_id) {
      return errorResponse(res, 'provider_id is required', null, 400);
    }
    if (!full_name || !phone) {
      return errorResponse(res, 'Full name and phone number are required', null, 400);
    }
    if (!origin_location || !destination_location) {
      return errorResponse(res, 'Origin and destination locations are required', null, 400);
    }

    const provider = await BusinessProfile.findById(provider_id);
    if (!provider) {
      return errorResponse(res, 'Transport provider not found', null, 404);
    }

    const refNumber = `TR-INQ-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

    const inquiry = await Inquiry.create({
      senderId: req.user ? req.user.id : null,
      businessId: provider._id,
      category: 'Transport',
      supplierType: 'transport',
      subject: `Transport Inquiry: ${cargo_type || 'Stone Material'} from ${origin_location} to ${destination_location}`,
      message: additional_notes || `Requesting ${vehicle_quantity}x ${vehicle_type || 'vehicle'} for ${cargo_weight || ''} ${quantity_unit}`,
      quantity: cargo_weight,
      unit: quantity_unit,
      transport_type,
      vehicle_type,
      vehicle_quantity,
      cargo_type,
      pickup_date,
      expected_delivery_date,
      special_handling,
      reference_number: refNumber,
      pickupLocation: {
        city: origin_location,
        address: origin_location
      },
      deliveryLocation: {
        city: destination_location,
        address: destination_location
      },
      contactInfo: {
        name: full_name,
        mobile: phone,
        email: email || '',
        city: city || ''
      },
      attachments,
      status: 'submitted'
    });

    return res.status(201).json({
      success: true,
      message: 'Transport inquiry submitted successfully.',
      data: {
        inquiry_id: inquiry._id,
        reference_number: refNumber,
        status: inquiry.status
      }
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transport-inquiries
exports.getMyTransportInquiries = async (req, res, next) => {
  try {
    const inquiries = await Inquiry.find({
      senderId: req.user.id,
      category: 'Transport'
    })
      .populate('businessId', 'company_name address owners')
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: 'Transport inquiries retrieved successfully.',
      data: inquiries
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transport-inquiries/:inquiry_id
exports.getTransportInquiryById = async (req, res, next) => {
  try {
    const inquiry = await Inquiry.findById(req.params.inquiry_id)
      .populate('businessId', 'company_name address owners')
      .lean();

    if (!inquiry) {
      return errorResponse(res, 'Transport inquiry not found', null, 404);
    }

    // Access control: must be sender, target provider owner, or admin
    const isSender = req.user && inquiry.senderId && inquiry.senderId.toString() === req.user.id;
    const isTargetProvider = req.user && inquiry.businessId && inquiry.businessId.userId && inquiry.businessId.userId.toString() === req.user.id;
    const isAdmin = req.user && req.user.role === 'admin';

    if (!isSender && !isTargetProvider && !isAdmin) {
      return errorResponse(res, 'You are not authorized to view this inquiry', null, 403);
    }

    return res.status(200).json({
      success: true,
      message: 'Transport inquiry details retrieved successfully.',
      data: inquiry
    });
  } catch (err) {
    next(err);
  }
};

// ==========================================
// 7. TRANSPORT QUOTE REQUESTS & QUOTATIONS
// ==========================================
// POST /api/v1/transport-quote-requests
exports.createTransportQuoteRequest = async (req, res, next) => {
  try {
    const {
      provider_id,
      provider_ids, // Multi-provider broadcast
      pickup_location,
      destination_location,
      cargo_type,
      cargo_weight,
      quantity_unit = 'tons',
      required_vehicle_type,
      vehicle_quantity = 1,
      preferred_pickup_date,
      required_delivery_date,
      budget,
      additional_notes,
      attachments = [],
      buyer_contact
    } = req.body;

    if (!pickup_location || !destination_location) {
      return errorResponse(res, 'Pickup and destination locations are required', null, 400);
    }

    const refNumber = `TR-QREQ-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;
    const targets = provider_ids && Array.isArray(provider_ids) && provider_ids.length > 0 ? provider_ids : (provider_id ? [provider_id] : []);

    if (targets.length === 0) {
      return errorResponse(res, 'At least one target transport provider must be specified', null, 400);
    }

    // Broadcast or single creation
    if (targets.length > 1) {
      const parentQuote = await QuoteRequest.create({
        userId: req.user.id,
        assignedSuppliers: targets,
        cargo_type,
        cargo_weight,
        quantity: cargo_weight || 1,
        unit: quantity_unit,
        required_vehicle_type,
        vehicle_quantity,
        pickup_location: { city: pickup_location, address: pickup_location },
        delivery_location: { city: destination_location, address: destination_location },
        preferred_pickup_date,
        required_delivery_date,
        budget,
        message: additional_notes || 'Requesting quotation for stone shipment',
        reference_number: refNumber,
        buyerContact: buyer_contact,
        attachments,
        status: 'sent_to_suppliers'
      });

      const childQuotes = await Promise.all(
        targets.map(pId =>
          QuoteRequest.create({
            userId: req.user.id,
            businessId: pId,
            parentQuoteId: parentQuote._id,
            cargo_type,
            cargo_weight,
            quantity: cargo_weight || 1,
            unit: quantity_unit,
            required_vehicle_type,
            vehicle_quantity,
            pickup_location: { city: pickup_location, address: pickup_location },
            delivery_location: { city: destination_location, address: destination_location },
            preferred_pickup_date,
            required_delivery_date,
            budget,
            message: additional_notes || 'Requesting quotation for stone shipment',
            reference_number: `${refNumber}-${pId.toString().slice(-3)}`,
            buyerContact: buyer_contact,
            attachments,
            status: 'submitted'
          })
        )
      );

      return res.status(201).json({
        success: true,
        message: 'Transport quote request dispatched to multiple providers.',
        data: {
          parent_quote_id: parentQuote._id,
          reference_number: refNumber,
          dispatched_count: childQuotes.length,
          quotes: childQuotes
        }
      });
    }

    // Single provider quote request
    const quote = await QuoteRequest.create({
      userId: req.user.id,
      businessId: targets[0],
      cargo_type,
      cargo_weight,
      quantity: cargo_weight || 1,
      unit: quantity_unit,
      required_vehicle_type,
      vehicle_quantity,
      pickup_location: { city: pickup_location, address: pickup_location },
      delivery_location: { city: destination_location, address: destination_location },
      preferred_pickup_date,
      required_delivery_date,
      budget,
      message: additional_notes || 'Requesting quotation for stone shipment',
      reference_number: refNumber,
      buyerContact: buyer_contact,
      attachments,
      status: 'submitted'
    });

    return res.status(201).json({
      success: true,
      message: 'Transport quote request submitted successfully.',
      data: {
        id: quote._id,
        reference_number: refNumber,
        status: quote.status
      }
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transport-quote-requests
exports.getMyTransportQuoteRequests = async (req, res, next) => {
  try {
    const quotes = await QuoteRequest.find({
      userId: req.user.id,
      parentQuoteId: { $exists: false }
    })
      .populate('businessId', 'company_name address owners')
      .populate('assignedSuppliers', 'company_name')
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: 'Transport quote requests retrieved successfully.',
      data: quotes
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transport-quote-requests/:request_id
exports.getTransportQuoteRequestById = async (req, res, next) => {
  try {
    const quote = await QuoteRequest.findById(req.params.request_id)
      .populate('businessId', 'company_name address owners')
      .populate('assignedSuppliers', 'company_name')
      .lean();

    if (!quote) {
      return errorResponse(res, 'Quote request not found', null, 404);
    }

    return res.status(200).json({
      success: true,
      message: 'Quote request details retrieved successfully.',
      data: quote
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/transport-quote-requests/:request_id/quotes (Provider submits quote)
exports.submitTransportQuote = async (req, res, next) => {
  try {
    const { request_id } = req.params;
    const {
      amount,
      pricing_unit = 'INR per ton',
      offered_capacity,
      vehicle_type,
      estimated_total,
      additional_charges = 0,
      taxes = 0,
      pickup_estimate,
      delivery_estimate,
      valid_until,
      terms
    } = req.body;

    if (!amount || amount <= 0) {
      return errorResponse(res, 'Valid quotation amount is required', null, 400);
    }

    const quoteReq = await QuoteRequest.findById(request_id);
    if (!quoteReq) {
      return errorResponse(res, 'Quote request not found', null, 404);
    }

    // Provider check
    const provider = await BusinessProfile.findOne({
      userId: req.user.id,
      business_type: { $in: ['transport_national', 'transport_local'] }
    });

    if (!provider) {
      return errorResponse(res, 'Only registered transport providers can submit quotations', null, 403);
    }

    // Verify quote request is assigned to this provider
    const isAssigned =
      (quoteReq.businessId && quoteReq.businessId.equals(provider._id)) ||
      (quoteReq.assignedSuppliers && quoteReq.assignedSuppliers.some(sId => sId.equals(provider._id)));

    if (!isAssigned) {
      return errorResponse(res, 'This quote request is not assigned to your business', null, 403);
    }

    const refNumber = `TR-QUO-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

    const response = await QuoteResponse.findOneAndUpdate(
      { quoteRequestId: quoteReq._id, supplierId: provider._id },
      {
        quoteRequestId: quoteReq._id,
        supplierId: provider._id,
        supplierUserId: req.user.id,
        offered_price: amount,
        currency: 'INR',
        unit: pricing_unit,
        offered_capacity,
        vehicle_type,
        estimated_total: estimated_total || amount,
        additional_charges,
        taxes,
        pickup_estimate,
        delivery_estimate,
        offer_validity: valid_until,
        reference_number: refNumber,
        terms_and_conditions: terms,
        status: 'submitted'
      },
      { upsert: true, new: true }
    );

    quoteReq.status = 'responded';
    await quoteReq.save();

    return res.status(201).json({
      success: true,
      message: 'Transport quote submitted successfully.',
      data: response
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/v1/transport-quote-requests/:request_id/quotes
exports.getTransportQuotesForRequest = async (req, res, next) => {
  try {
    const { request_id } = req.params;
    const quoteReq = await QuoteRequest.findById(request_id);
    if (!quoteReq) {
      return errorResponse(res, 'Quote request not found', null, 404);
    }

    const isBuyerOwner = quoteReq.userId.toString() === req.user.id;
    const provider = await BusinessProfile.findOne({ userId: req.user.id });

    if (isBuyerOwner || req.user.role === 'admin') {
      const responses = await QuoteResponse.find({ quoteRequestId: quoteReq._id })
        .populate('supplierId', 'company_name owners address rating is_verified')
        .lean();
      return res.status(200).json({
        success: true,
        message: 'Transport quotes retrieved successfully.',
        data: responses
      });
    }

    // If provider, strictly return only their own quote response (Confidentiality)
    if (provider) {
      const response = await QuoteResponse.findOne({ quoteRequestId: quoteReq._id, supplierId: provider._id })
        .populate('supplierId', 'company_name owners address')
        .lean();
      return res.status(200).json({
        success: true,
        message: 'Your transport quotation retrieved successfully.',
        data: response ? [response] : []
      });
    }

    return errorResponse(res, 'Not authorized to view these quotes', null, 403);
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/transport-quotes/:quote_id/accept
exports.acceptTransportQuote = async (req, res, next) => {
  try {
    const quoteResp = await QuoteResponse.findById(req.params.quote_id);
    if (!quoteResp) {
      return errorResponse(res, 'Quote not found', null, 404);
    }

    const quoteReq = await QuoteRequest.findById(quoteResp.quoteRequestId);
    if (!quoteReq || quoteReq.userId.toString() !== req.user.id) {
      return errorResponse(res, 'Only the requesting buyer can accept this quote', null, 403);
    }

    if (quoteResp.status === 'accepted') {
      return errorResponse(res, 'This quote is already accepted', null, 400);
    }

    quoteResp.status = 'accepted';
    await quoteResp.save();

    quoteReq.status = 'accepted';
    await quoteReq.save();

    return res.status(200).json({
      success: true,
      message: 'Transport quotation accepted successfully.',
      data: quoteResp
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/transport-quotes/:quote_id/reject
exports.rejectTransportQuote = async (req, res, next) => {
  try {
    const quoteResp = await QuoteResponse.findById(req.params.quote_id);
    if (!quoteResp) {
      return errorResponse(res, 'Quote not found', null, 404);
    }

    const quoteReq = await QuoteRequest.findById(quoteResp.quoteRequestId);
    if (!quoteReq || quoteReq.userId.toString() !== req.user.id) {
      return errorResponse(res, 'Only the requesting buyer can reject this quote', null, 403);
    }

    quoteResp.status = 'rejected';
    await quoteResp.save();

    return res.status(200).json({
      success: true,
      message: 'Transport quotation rejected.',
      data: quoteResp
    });
  } catch (err) {
    next(err);
  }
};

// ==========================================
// 8. FAVORITES / SAVED TRANSPORTERS
// ==========================================
// GET /api/v1/favorites/transports
exports.getFavoriteTransports = async (req, res, next) => {
  try {
    const favorites = await BusinessFavorite.find({ userId: req.user.id })
      .populate({
        path: 'businessId',
        match: { business_type: { $in: ['transport_national', 'transport_local'] } }
      })
      .sort({ createdAt: -1 })
      .lean();

    const filtered = favorites.filter(f => f.businessId).map(f => ({
      favorite_id: f._id,
      provider: {
        id: f.businessId._id,
        name: f.businessId.company_name,
        category: f.businessId.transport_category,
        is_verified: f.businessId.is_verified || f.businessId.verification_status === 'approved',
        location: {
          city: f.businessId.address?.district,
          state: f.businessId.address?.state
        },
        phone: f.businessId.owners?.[0]?.phone,
        whatsapp_url: formatWhatsAppUrl(f.businessId.owners?.[0]?.whatsapp || f.businessId.owners?.[0]?.phone)
      },
      saved_at: f.createdAt
    }));

    return res.status(200).json({
      success: true,
      message: 'Favorite transport providers retrieved successfully.',
      data: filtered
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/v1/favorites/transports/:provider_id
exports.addFavoriteTransport = async (req, res, next) => {
  try {
    const { provider_id } = req.params;
    const provider = await BusinessProfile.findOne({
      _id: provider_id,
      business_type: { $in: ['transport_national', 'transport_local'] }
    });

    if (!provider) {
      return errorResponse(res, 'Transport provider not found', null, 404);
    }

    const existing = await BusinessFavorite.findOne({ userId: req.user.id, businessId: provider._id });
    if (existing) {
      return res.status(200).json({
        success: true,
        message: 'Provider is already in favorites.',
        data: existing
      });
    }

    const fav = await BusinessFavorite.create({
      userId: req.user.id,
      businessId: provider._id
    });

    return res.status(201).json({
      success: true,
      message: 'Transport provider saved to favorites.',
      data: fav
    });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/v1/favorites/transports/:provider_id
exports.removeFavoriteTransport = async (req, res, next) => {
  try {
    const { provider_id } = req.params;
    await BusinessFavorite.findOneAndDelete({ userId: req.user.id, businessId: provider_id });

    return res.status(200).json({
      success: true,
      message: 'Transport provider removed from favorites.'
    });
  } catch (err) {
    next(err);
  }
};

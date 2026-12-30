// Centre of each city customers can pick, used to find trucks around it.
// Add a line here when a city is added in the admin panel; without one, that
// city still lists its registered drivers but has no "within 50 km" search.
const CENTERS = {
  kishangarh: [26.5901, 74.8540],
  jalore: [25.3456, 72.6156],
  rajsamand: [25.0715, 73.8798],
  udaipur: [24.5858, 73.7135],
  jaipur: [26.9196, 75.7878],
  jodhpur: [26.2684, 73.0059],
  chittorgarh: [24.8896, 74.6240],
  chittor: [24.8896, 74.6240],
  aburoad: [24.4801, 72.7819],
  ahmedabad: [23.0258, 72.5873],
  palanpur: [24.1713, 72.4383],
  mehsana: [23.5986, 72.3847],
  idar: [23.8415, 73.0007],
  himmatnagar: [23.5989, 72.9660],
  bengaluru: [12.9719, 77.5937],
  ilkal: [15.9592, 76.1135],
  ongole: [15.5036, 80.0445],
  chittoor: [13.2106, 79.0956],
  karimnagar: [18.4392, 79.1286],
  hyderabad: [17.3841, 78.4564],
  krishnagiri: [12.5192, 78.2138],
  salem: [11.6538, 78.1554],
  dharmapuri: [12.1277, 78.1579],
  madurai: [9.9190, 78.1195],
  villupuram: [11.9398, 79.4924],
  kolkata: [22.5726, 88.3639],
  howrah: [22.5958, 88.2636]
};

const getCityCenter = (name) => {
  const found = CENTERS[(name || '').toLowerCase().replace(/[^a-z]/g, '')];
  return found ? { latitude: found[0], longitude: found[1] } : null;
};

module.exports = { getCityCenter };

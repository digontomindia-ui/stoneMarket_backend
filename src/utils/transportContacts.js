// Contact cards for National Transport profiles: these show the business
// owners, never drivers. (Local Transport profiles show drivers instead.)

const isDriverOnly = (designation = '') =>
  /driver/i.test(designation) &&
  !/owner|director|proprietor|partner|founder|\bmd\b|\bceo\b/i.test(designation);

const getNationalOwnerContacts = (profile) => {
  const saved = (profile.owners || []).filter(o => (o.name || '').trim());
  const primary = saved.find(o => o.is_primary) || saved[0];

  const contacts = saved
    // The primary contact is the owner even when labelled 'Driver', because older
    // versions saved that as the default designation. Other drivers are left out.
    .filter(o => o === primary || !isDriverOnly(o.designation || ''))
    .map(o => {
      const designation = (o.designation || '').trim();
      return {
        _id: o._id,
        name: o.name.trim(),
        designation: !designation || isDriverOnly(designation) ? 'Owner' : designation,
        phone: o.phone || null,
        whatsapp: o.whatsapp || o.phone || null,
        photo: o.photo || null,
        is_primary: o === primary
      };
    });

  if (contacts.length > 0) return contacts;

  const phone = profile.owners?.[0]?.phone || profile.phone || null;
  if (!phone) return [];
  return [{
    _id: profile._id,
    name: 'Owner Contact',
    designation: 'Owner',
    phone,
    whatsapp: profile.owners?.[0]?.whatsapp || phone,
    photo: null,
    is_primary: true
  }];
};

module.exports = { getNationalOwnerContacts };

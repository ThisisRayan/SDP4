const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

let PORT = parseInt(process.env.PORT, 10) || 3000;
const PUBLIC_DIR = __dirname;
const TICKETS_FILE = path.join(PUBLIC_DIR, 'tickets.json');
const SENSORS_FILE = path.join(PUBLIC_DIR, 'sensors.json');
const LOGS_FILE = path.join(PUBLIC_DIR, 'logs.json');
const PROFILES_FILE = path.join(PUBLIC_DIR, 'profiles.json');
const FACILITY_FILE = path.join(PUBLIC_DIR, 'facility.json');
const ACCOUNTS_FILE = path.join(PUBLIC_DIR, 'accounts.json');
const SYSTEM_SETTINGS_FILE = path.join(PUBLIC_DIR, 'system-settings.json');
const PRIVATE_DATA_FILES = ['accounts.json', 'profiles.json', 'system-settings.json'];
const MAX_LOGS = 300;
const FACILITY_SLOT_TYPES = ['Standard', 'Sedan', 'SUV', 'EV Charge', 'Motorcycle'];
const AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PARKING_GRACE_PERIOD_MS = 5 * 60 * 1000;
const DEMO_MANAGEMENT_EMAIL = 'parkadmin@gmail.com';
const authSessions = new Map();
const DEMO_ACCOUNTS = {
  'admin@parking-system.test': {
    password: 'admin123',
    role: 'ADMIN',
    name: 'Facility Administrator'
  },
  'driver@parking-system.test': {
    password: 'user123',
    role: 'USER',
    name: 'Registered Driver'
  }
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg'
};

function getLocalNetworkIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ name, address: net.address });
      }
    }
  }
  return ips;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;

    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > 32768) tooLarge = true;
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error('Request body is too large.'));
        return;
      }
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        reject(new Error('Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function readTickets() {
  if (!fs.existsSync(TICKETS_FILE)) return new Map();
  const storedTickets = JSON.parse(fs.readFileSync(TICKETS_FILE, 'utf8'));
  return new Map(storedTickets.map(ticket => [ticket.ticketId, ticket]));
}

function writeTickets(tickets) {
  const tempFile = `${TICKETS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify([...tickets.values()], null, 2));
  fs.renameSync(tempFile, TICKETS_FILE);
}

function readSensors() {
  const storedSensors = JSON.parse(fs.readFileSync(SENSORS_FILE, 'utf8'));
  return new Map(storedSensors.map(sensor => [sensor.id, sensor]));
}

function writeSensors(sensors) {
  const tempFile = `${SENSORS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify([...sensors.values()], null, 2));
  fs.renameSync(tempFile, SENSORS_FILE);
}

function createDefaultFacility() {
  const slots = Array.from({ length: 8 }, (_, index) => {
    const number = index + 1;
    return {
      id: `A-${String(number).padStart(2, '0')}`,
      type: [3, 6].includes(number) ? 'EV Charge' : 'Standard'
    };
  });
  return { decks: [{ level: 1, zones: [{ name: 'Zone A', code: 'A', slots }] }] };
}

function readFacility() {
  if (!fs.existsSync(FACILITY_FILE)) {
    const facility = createDefaultFacility();
    writeFacility(facility);
    return facility;
  }
  return JSON.parse(fs.readFileSync(FACILITY_FILE, 'utf8'));
}

function writeFacility(facility) {
  const tempFile = `${FACILITY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(facility, null, 2));
  fs.renameSync(tempFile, FACILITY_FILE);
}

function createZoneCode(name, zones) {
  const words = name.toUpperCase().match(/[A-Z0-9]+/g) || ['ZONE'];
  const base = (words.length > 1 ? words.map(word => word[0]).join('') : words[0].slice(0, 3)).slice(0, 3);
  let code = base;
  let suffix = 2;
  while (zones.some(zone => zone.code === code)) {
    code = `${base.slice(0, 2)}${suffix++}`;
  }
  return code;
}

function addFacilitySensors(slots) {
  const sensors = readSensors();
  let changed = false;
  slots.forEach(slot => {
    if (sensors.has(slot.id)) return;
    sensors.set(slot.id, { id: slot.id, status: 'FUNCTIONING', adminClosed: false });
    changed = true;
  });
  if (changed) writeSensors(sensors);
}

function findActiveTicketForSlots(slotIds) {
  const slotIdSet = new Set(slotIds);
  return [...readTickets().values()].find(ticket =>
    ['BOOKED', 'PARKED'].includes(ticket.status) && slotIdSet.has(ticket.assignedSlot)
  );
}

function removeFacilitySensors(slotIds) {
  const sensors = readSensors();
  let changed = false;
  slotIds.forEach(slotId => {
    if (sensors.delete(slotId)) changed = true;
  });
  if (changed) writeSensors(sensors);
}

function getFacilityZone(facility, level, code) {
  const deck = facility.decks.find(item => item.level === level);
  return { deck, zone: deck?.zones.find(item => item.code === code) };
}

function isSlotCompatibleWithVehicle(slotType, vehicleType) {
  const vehicle = String(vehicleType || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (slotType === 'EV Charge') return vehicle === 'ev suv' || vehicle === 'ev sedan';
  if (slotType === 'Motorcycle') return vehicle.includes('motorcycle');
  if (slotType === 'SUV' || slotType === 'Sedan') return vehicle === 'suv' || vehicle === 'sedan';
  return slotType === 'Standard';
}

function readLogs() {
  if (!fs.existsSync(LOGS_FILE)) {
    const initialLogs = [{
      id: 1,
      timestamp: new Date().toISOString(),
      channel: 'SYSTEM',
      message: 'ESP32 CAN-Bus controller initialized. All 8 Ultrasonic nodes online.'
    }];
    writeLogs(initialLogs);
    return initialLogs;
  }
  try {
    const content = fs.readFileSync(LOGS_FILE, 'utf8');
    return JSON.parse(content || '[]');
  } catch {
    return [];
  }
}

function writeLogs(logs) {
  const tempFile = `${LOGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(logs.slice(-MAX_LOGS), null, 2));
  fs.renameSync(tempFile, LOGS_FILE);
}

function readProfiles() {
  if (!fs.existsSync(PROFILES_FILE)) {
    const defaultProfiles = {
      'driver@parking-system.test': {
        email: 'driver@parking-system.test',
        fullName: 'Alex Morgan',
        phone: '+1 (555) 234-5678',
        plate: 'NY-7842-AB',
        vehicleType: 'Sedan',
        notes: 'Priority Access Member'
      }
    };
    writeProfiles(defaultProfiles);
    return defaultProfiles;
  }
  try {
    return JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeProfiles(profiles) {
  const tempFile = `${PROFILES_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(profiles, null, 2));
  fs.renameSync(tempFile, PROFILES_FILE);
}

function readAccounts() {
  if (!fs.existsSync(ACCOUNTS_FILE)) return {};
  return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
}

function writeAccounts(accounts) {
  const tempFile = `${ACCOUNTS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(accounts, null, 2));
  fs.renameSync(tempFile, ACCOUNTS_FILE);
}

function readSystemSettings() {
  if (!fs.existsSync(SYSTEM_SETTINGS_FILE)) return { demoAccountsEnabled: false };
  const settings = JSON.parse(fs.readFileSync(SYSTEM_SETTINGS_FILE, 'utf8'));
  return { demoAccountsEnabled: settings.demoAccountsEnabled === true };
}

function writeSystemSettings(settings) {
  const tempFile = `${SYSTEM_SETTINGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
  fs.renameSync(tempFile, SYSTEM_SETTINGS_FILE);
}

function getRequestSession(req) {
  const cookie = (req.headers.cookie || '').split(';').map(value => value.trim())
    .find(value => value.startsWith('parking_session='));
  if (!cookie) return null;
  const token = cookie.slice('parking_session='.length);
  const session = authSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    authSessions.delete(token);
    return null;
  }
  return session;
}

function createAuthSession(res, account) {
  const token = crypto.randomBytes(32).toString('hex');
  authSessions.set(token, {
    email: account.email,
    role: account.role,
    name: account.name,
    expiresAt: Date.now() + AUTH_SESSION_TTL_MS
  });
  res.setHeader('Set-Cookie', `parking_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${AUTH_SESSION_TTL_MS / 1000}`);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, account) {
  if (!account?.passwordSalt || !account?.passwordHash) return false;
  const actualHash = crypto.scryptSync(password, account.passwordSalt, 64);
  const expectedHash = Buffer.from(account.passwordHash, 'hex');
  return actualHash.length === expectedHash.length && crypto.timingSafeEqual(actualHash, expectedHash);
}

async function handleTicketApi(req, res, pathname, searchParams) {
  try {
    if (pathname === '/api/settings/demo-accounts' && req.method === 'GET') {
      sendJson(res, 200, readSystemSettings());
      return;
    }

    if (pathname === '/api/settings/demo-accounts' && req.method === 'PUT') {
      const session = getRequestSession(req);
      if (session?.role !== 'ADMIN' || session.email !== DEMO_MANAGEMENT_EMAIL) {
        sendJson(res, 403, { error: 'Only the designated administrator can manage demo accounts.' });
        return;
      }
      const input = await readJsonBody(req);
      if (typeof input.demoAccountsEnabled !== 'boolean') {
        sendJson(res, 400, { error: 'Demo account setting must be enabled or disabled.' });
        return;
      }
      const settings = { demoAccountsEnabled: input.demoAccountsEnabled };
      writeSystemSettings(settings);
      sendJson(res, 200, settings);
      return;
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const email = String(input.email || '').trim().toLowerCase();
      const password = String(input.password || '');
      const demoAccount = DEMO_ACCOUNTS[email];
      if (demoAccount && !readSystemSettings().demoAccountsEnabled) {
        sendJson(res, 401, { error: 'Demo accounts are disabled.' });
        return;
      }
      let account;
      if (demoAccount && demoAccount.password === password) {
        account = { email, role: demoAccount.role, name: demoAccount.name };
      } else {
        const savedAccount = readAccounts()[email];
        if (savedAccount && verifyPassword(password, savedAccount)) {
          account = { email, role: savedAccount.role, name: savedAccount.name };
        }
      }
      if (!account) {
        sendJson(res, 401, { error: 'Email or password is incorrect.' });
        return;
      }
      createAuthSession(res, account);
      sendJson(res, 200, { user: account });
      return;
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const cookie = (req.headers.cookie || '').split(';').map(value => value.trim())
        .find(value => value.startsWith('parking_session='));
      if (cookie) authSessions.delete(cookie.slice('parking_session='.length));
      res.setHeader('Set-Cookie', 'parking_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      sendJson(res, 200, { loggedOut: true });
      return;
    }

    if (pathname === '/api/auth/register' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const email = String(input.email || '').trim().toLowerCase();
      const name = String(input.name || '').trim();
      const phone = String(input.phone || '').trim();
      const driverLicenseNumber = String(input.driverLicenseNumber || '').trim();
      const nidNumber = String(input.nidNumber || '').trim();
      const password = String(input.password || '');
      const role = String(input.role || 'USER').toUpperCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || name.length < 1 || name.length > 80) {
        sendJson(res, 400, { error: 'Enter a valid email address and a name up to 80 characters.' });
        return;
      }
      if (role === 'USER' && (
        phone.length < 1 || phone.length > 32
        || driverLicenseNumber.length < 1 || driverLicenseNumber.length > 32
        || nidNumber.length < 1 || nidNumber.length > 32
      )) {
        sendJson(res, 400, { error: 'Phone number, driver license number, and NID number are required (up to 32 characters each).' });
        return;
      }
      if (password.length < 8 || password.length > 128) {
        sendJson(res, 400, { error: 'Password must be between 8 and 128 characters.' });
        return;
      }
      if (!['USER', 'ADMIN'].includes(role)) {
        sendJson(res, 400, { error: 'Choose a valid account type.' });
        return;
      }
      const session = getRequestSession(req);
      if (role === 'ADMIN' && (session?.role !== 'ADMIN' || session.email !== DEMO_MANAGEMENT_EMAIL)) {
        sendJson(res, 403, { error: 'Only the designated administrator can create administrator accounts.' });
        return;
      }
      if (DEMO_ACCOUNTS[email]) {
        sendJson(res, 409, { error: 'That email is reserved for a demo account.' });
        return;
      }

      const accounts = readAccounts();
      if (accounts[email]) {
        sendJson(res, 409, { error: 'An account with that email already exists.' });
        return;
      }
      const passwordCredentials = hashPassword(password);
      const account = { email, name, role, passwordSalt: passwordCredentials.salt, passwordHash: passwordCredentials.hash };
      accounts[email] = account;
      writeAccounts(accounts);

      const profiles = readProfiles();
      profiles[email] = role === 'ADMIN'
        ? {
          email, role, fullName: name,
          adminId: `ADMIN-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          facilityName: 'Central Deck', location: '', department: 'Parking Operations', phone: ''
        }
        : {
          email,
          fullName: name,
          phone,
          driverLicenseNumber,
          nidNumber,
          plate: '',
          vehicleType: 'Sedan',
          notes: ''
        };
      writeProfiles(profiles);

      sendJson(res, 201, { email, name, role });
      return;
    }

    if (pathname === '/api/facility' && req.method === 'GET') {
      sendJson(res, 200, readFacility());
      return;
    }

    if (pathname === '/api/facility/decks' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const level = Number(input.level);
      const zoneName = String(input.zoneName || '').trim();
      if (!Number.isInteger(level) || level < 1 || level > 99) {
        sendJson(res, 400, { error: 'Deck level must be a whole number from 1 to 99.' });
        return;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9 _'-]{0,39}$/.test(zoneName)) {
        sendJson(res, 400, { error: 'Zone name must be 1 to 40 letters, numbers, spaces, apostrophes, or hyphens.' });
        return;
      }

      const facility = readFacility();
      if (facility.decks.some(deck => deck.level === level)) {
        sendJson(res, 409, { error: `Deck level ${level} already exists. Add a zone to that level instead.` });
        return;
      }
      facility.decks.push({
        level,
        zones: [{ name: zoneName, code: createZoneCode(zoneName, []), slots: [] }]
      });
      facility.decks.sort((a, b) => a.level - b.level);
      writeFacility(facility);
      sendJson(res, 201, facility);
      return;
    }

    if (pathname === '/api/facility/zones' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const level = Number(input.level);
      const zoneName = String(input.zoneName || '').trim();
      if (!Number.isInteger(level) || !/^[A-Za-z0-9][A-Za-z0-9 _'-]{0,39}$/.test(zoneName)) {
        sendJson(res, 400, { error: 'Choose a deck and enter a valid zone name.' });
        return;
      }
      const facility = readFacility();
      const deck = facility.decks.find(item => item.level === level);
      if (!deck) {
        sendJson(res, 404, { error: `Deck level ${level} was not found.` });
        return;
      }
      if (deck.zones.some(zone => zone.name.toLowerCase() === zoneName.toLowerCase())) {
        sendJson(res, 409, { error: 'That zone name already exists on this deck.' });
        return;
      }
      deck.zones.push({ name: zoneName, code: createZoneCode(zoneName, deck.zones), slots: [] });
      writeFacility(facility);
      sendJson(res, 201, facility);
      return;
    }

    if (pathname === '/api/facility/slots' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const level = Number(input.level);
      const zoneName = String(input.zoneName || '').trim();
      const type = String(input.type || '');
      const count = Number(input.count);
      if (!Number.isInteger(level) || !Number.isInteger(count) || count < 1 || count > 50 || !FACILITY_SLOT_TYPES.includes(type)) {
        sendJson(res, 400, { error: 'Choose a deck, slot type, and a count from 1 to 50.' });
        return;
      }

      const facility = readFacility();
      const deck = facility.decks.find(item => item.level === level);
      const zone = deck?.zones.find(item => item.name === zoneName);
      if (!zone) {
        sendJson(res, 404, { error: 'The selected deck zone was not found.' });
        return;
      }
      const existingIds = new Set(facility.decks.flatMap(item => item.zones.flatMap(existingZone => existingZone.slots.map(slot => slot.id))));
      let nextNumber = zone.slots.length + 1;
      const newSlots = [];
      while (newSlots.length < count) {
        const id = `L${level}-${zone.code}-${String(nextNumber++).padStart(2, '0')}`;
        if (existingIds.has(id)) continue;
        const slot = { id, type };
        zone.slots.push(slot);
        newSlots.push(slot);
      }
      addFacilitySensors(newSlots);
      writeFacility(facility);
      sendJson(res, 201, { facility, addedSlots: newSlots });
      return;
    }

    if (pathname === '/api/facility/zones' && req.method === 'PUT') {
      const input = await readJsonBody(req);
      const level = Number(input.level);
      const code = String(input.code || '');
      const name = String(input.name || '').trim();
      if (!Number.isInteger(level) || !/^[A-Z0-9]{1,4}$/.test(code) || !/^[A-Za-z0-9][A-Za-z0-9 _'-]{0,39}$/.test(name)) {
        sendJson(res, 400, { error: 'Choose a deck and enter a valid zone name.' });
        return;
      }
      const facility = readFacility();
      const { deck, zone } = getFacilityZone(facility, level, code);
      if (!zone) {
        sendJson(res, 404, { error: 'The selected zone was not found.' });
        return;
      }
      if (deck.zones.some(item => item.code !== code && item.name.toLowerCase() === name.toLowerCase())) {
        sendJson(res, 409, { error: 'That zone name already exists on this deck.' });
        return;
      }
      zone.name = name;
      writeFacility(facility);
      sendJson(res, 200, facility);
      return;
    }

    if (pathname === '/api/facility/slots' && req.method === 'DELETE') {
      const input = await readJsonBody(req);
      const level = Number(input.level);
      const code = String(input.code || '');
      const slotId = String(input.slotId || '');
      const facility = readFacility();
      const { zone } = getFacilityZone(facility, level, code);
      if (!zone || !zone.slots.some(slot => slot.id === slotId)) {
        sendJson(res, 404, { error: 'The selected bay was not found.' });
        return;
      }
      const activeTicket = findActiveTicketForSlots([slotId]);
      if (activeTicket) {
        sendJson(res, 409, { error: `Bay ${slotId} is assigned to active ticket ${activeTicket.ticketId} and cannot be deleted.` });
        return;
      }
      zone.slots = zone.slots.filter(slot => slot.id !== slotId);
      removeFacilitySensors([slotId]);
      writeFacility(facility);
      sendJson(res, 200, facility);
      return;
    }

    const facilitySlotMatch = pathname.match(/^\/api\/facility\/slots\/([A-Z0-9-]{1,24})$/);
    if (facilitySlotMatch && req.method === 'PUT') {
      const slotId = facilitySlotMatch[1];
      const input = await readJsonBody(req);
      const type = String(input.type || '');
      if (!FACILITY_SLOT_TYPES.includes(type)) {
        sendJson(res, 400, { error: 'Choose a valid bay type.' });
        return;
      }
      const facility = readFacility();
      const slot = facility.decks.flatMap(deck => deck.zones.flatMap(zone => zone.slots)).find(item => item.id === slotId);
      if (!slot) {
        sendJson(res, 404, { error: 'The selected bay was not found.' });
        return;
      }
      const activeTicket = findActiveTicketForSlots([slotId]);
      if (activeTicket && slot.type !== type) {
        sendJson(res, 409, { error: `Bay ${slotId} is assigned to active ticket ${activeTicket.ticketId} and its type cannot be changed.` });
        return;
      }
      slot.type = type;
      writeFacility(facility);
      sendJson(res, 200, facility);
      return;
    }

    if (pathname === '/api/facility/zones' && req.method === 'DELETE') {
      const input = await readJsonBody(req);
      const level = Number(input.level);
      const code = String(input.code || '');
      const facility = readFacility();
      const { deck, zone } = getFacilityZone(facility, level, code);
      if (!zone) {
        sendJson(res, 404, { error: 'The selected zone was not found.' });
        return;
      }
      const slotIds = zone.slots.map(slot => slot.id);
      const activeTicket = findActiveTicketForSlots(slotIds);
      if (activeTicket) {
        sendJson(res, 409, { error: `Zone cannot be deleted while bay ${activeTicket.assignedSlot} has active ticket ${activeTicket.ticketId}.` });
        return;
      }
      deck.zones = deck.zones.filter(item => item.code !== code);
      removeFacilitySensors(slotIds);
      writeFacility(facility);
      sendJson(res, 200, facility);
      return;
    }

    const facilityDeckMatch = pathname.match(/^\/api\/facility\/decks\/(\d{1,2})$/);
    if (facilityDeckMatch && req.method === 'DELETE') {
      const level = Number(facilityDeckMatch[1]);
      const facility = readFacility();
      const deck = facility.decks.find(item => item.level === level);
      if (!deck) {
        sendJson(res, 404, { error: `Deck level ${level} was not found.` });
        return;
      }
      const slotIds = deck.zones.flatMap(zone => zone.slots.map(slot => slot.id));
      const activeTicket = findActiveTicketForSlots(slotIds);
      if (activeTicket) {
        sendJson(res, 409, { error: `Deck ${level} cannot be deleted while bay ${activeTicket.assignedSlot} has active ticket ${activeTicket.ticketId}.` });
        return;
      }
      facility.decks = facility.decks.filter(item => item.level !== level);
      removeFacilitySensors(slotIds);
      writeFacility(facility);
      sendJson(res, 200, facility);
      return;
    }

    if (pathname === '/api/profile' && req.method === 'GET') {
      const email = searchParams.get('email')?.trim().toLowerCase();
      if (!email) {
        sendJson(res, 400, { error: 'Email parameter is required.' });
        return;
      }
      const session = getRequestSession(req);
      if (!session || session.email !== email) {
        sendJson(res, 401, { error: 'Sign in to access this profile.' });
        return;
      }
      const profiles = readProfiles();
      const profile = session.role === 'ADMIN'
        ? {
          ...profiles[email],
          email,
          role: 'ADMIN',
          fullName: profiles[email]?.fullName || session.name || 'Facility Administrator',
          adminId: profiles[email]?.adminId || (email === 'admin@parking-system.test' ? 'ADMIN-001' : 'ADMIN'),
          facilityName: profiles[email]?.facilityName || 'Central Deck',
          location: profiles[email]?.location || '',
          department: profiles[email]?.department || 'Parking Operations',
          phone: profiles[email]?.phone || ''
        }
        : profiles[email] || {
          email,
          fullName: email.split('@')[0],
          phone: '',
          plate: 'NY-7842-AB',
          vehicleType: 'Sedan',
          notes: ''
        };
      sendJson(res, 200, profile);
      return;
    }

    if (pathname === '/api/profile' && req.method === 'PUT') {
      const update = await readJsonBody(req);
      const email = String(update.email || '').trim().toLowerCase();
      const session = getRequestSession(req);
      if (!session || session.email !== email || (update.role && session.role !== update.role)) {
        sendJson(res, 401, { error: 'You can only update your own signed-in profile.' });
        return;
      }
      if (!email || !email.includes('@')) {
        sendJson(res, 400, { error: 'Valid email is required.' });
        return;
      }
      const profiles = readProfiles();
      const existing = profiles[email] || {};
      const savedProfile = session.role === 'ADMIN'
        ? {
          ...existing,
          email,
          role: 'ADMIN',
          fullName: String(update.fullName || '').trim(),
          adminId: String(update.adminId || '').trim(),
          facilityName: String(update.facilityName || '').trim(),
          location: String(update.location || '').trim(),
          department: String(update.department || '').trim(),
          phone: String(update.phone || '').trim()
        }
        : {
          ...existing,
          email,
          fullName: String(update.fullName !== undefined ? update.fullName : existing.fullName || '').trim(),
          phone: String(update.phone !== undefined ? update.phone : existing.phone || '').trim(),
          driverLicenseNumber: String(update.driverLicenseNumber !== undefined
            ? update.driverLicenseNumber
            : existing.driverLicenseNumber || '').trim(),
          nidNumber: String(update.nidNumber !== undefined
            ? update.nidNumber
            : existing.nidNumber || '').trim(),
          plate: String(update.plate !== undefined ? update.plate : existing.plate || 'NY-7842-AB').trim().toUpperCase(),
          vehicleType: String(update.vehicleType !== undefined ? update.vehicleType : existing.vehicleType || 'Sedan').trim(),
          notes: String(update.notes !== undefined ? update.notes : existing.notes || '').trim()
        };
      if (session.role === 'USER' && (
        savedProfile.driverLicenseNumber.length > 32
        || savedProfile.nidNumber.length > 32
      )) {
        sendJson(res, 400, { error: 'Driver license number and NID number must be 32 characters or fewer.' });
        return;
      }
      if (session.role === 'USER') {
        savedProfile.email = email;
        savedProfile.fullName = String(update.fullName || '').trim();
      }
      profiles[email] = savedProfile;
      writeProfiles(profiles);
      sendJson(res, 200, savedProfile);
      return;
    }

    if (pathname === '/api/logs' && req.method === 'GET') {
      const since = parseInt(searchParams.get('since'), 10);
      const allLogs = readLogs();
      if (!isNaN(since)) {
        const filtered = allLogs.filter(item => item.id > since);
        sendJson(res, 200, filtered);
      } else {
        sendJson(res, 200, allLogs.slice(-100));
      }
      return;
    }

    if (pathname === '/api/logs' && req.method === 'POST') {
      const entry = await readJsonBody(req);
      if (!entry.channel || !entry.message) {
        sendJson(res, 400, { error: 'Channel and message are required.' });
        return;
      }
      const logs = readLogs();
      const lastId = logs.length > 0 ? (logs[logs.length - 1].id || 0) : 0;
      const newLog = {
        id: lastId + 1,
        timestamp: entry.timestamp || new Date().toISOString(),
        channel: String(entry.channel).trim().toUpperCase(),
        message: String(entry.message).trim()
      };
      logs.push(newLog);
      writeLogs(logs);
      sendJson(res, 201, newLog);
      return;
    }

    if (pathname === '/api/logs' && req.method === 'DELETE') {
      const clearEntry = {
        id: 1,
        timestamp: new Date().toISOString(),
        channel: 'SYSTEM',
        message: 'Log stream cleared by operator.'
      };
      writeLogs([clearEntry]);
      sendJson(res, 200, { cleared: true, logs: [clearEntry] });
      return;
    }

    if (pathname === '/api/sensors' && req.method === 'GET') {
      sendJson(res, 200, [...readSensors().values()]);
      return;
    }

    const sensorMatch = pathname.match(/^\/api\/sensors\/([A-Z0-9-]{1,24})$/);
    if (sensorMatch && req.method === 'PUT') {
      const sensors = readSensors();
      const sensorId = sensorMatch[1];
      if (!sensors.has(sensorId)) {
        sendJson(res, 404, { error: 'Sensor not found.' });
        return;
      }

      const update = await readJsonBody(req);
      if (update.status !== undefined && !['FUNCTIONING', 'NON_FUNCTIONING'].includes(update.status)) {
        sendJson(res, 400, { error: 'Sensor status must be FUNCTIONING or NON_FUNCTIONING.' });
        return;
      }
      if (update.adminClosed !== undefined && typeof update.adminClosed !== 'boolean') {
        sendJson(res, 400, { error: 'Bay closure must be a boolean.' });
        return;
      }

      const sensor = { ...sensors.get(sensorId), ...update, id: sensorId };
      sensors.set(sensorId, sensor);
      writeSensors(sensors);
      sendJson(res, 200, sensor);
      return;
    }

    const tickets = readTickets();

    if (pathname === '/api/tickets' && req.method === 'GET') {
      const ownerEmail = searchParams.get('ownerEmail')?.trim().toLowerCase();
      const results = ownerEmail
        ? [...tickets.values()].filter(ticket => ticket.ownerEmail === ownerEmail)
        : [...tickets.values()];
      sendJson(res, 200, results);
      return;
    }

    if (pathname === '/api/tickets' && req.method === 'POST') {
      const ticket = await readJsonBody(req);
      const currentTickets = readTickets();
      ticket.ownerEmail = String(ticket.ownerEmail || '').trim().toLowerCase();
      if (!/^AP-\d{5}$/.test(ticket.ticketId || '') || !ticket.plate || !ticket.ownerEmail.includes('@')) {
        sendJson(res, 400, { error: 'A valid ticket ID, plate, and driver account are required.' });
        return;
      }
      if (currentTickets.has(ticket.ticketId)) {
        sendJson(res, 409, { error: 'This ticket ID already exists.' });
        return;
      }
      const activeOwnerTicket = ticket.ownerEmail && [...currentTickets.values()].find(existing =>
        existing.ownerEmail === ticket.ownerEmail && existing.status !== 'CHECKED_OUT'
      );
      if (activeOwnerTicket) {
        sendJson(res, 409, {
          error: 'Check out with your current pass before creating another one.',
          ticket: activeOwnerTicket
        });
        return;
      }
      const activePlate = [...currentTickets.values()].find(existing =>
        existing.plate === ticket.plate && existing.status !== 'CHECKED_OUT'
      );
      if (activePlate) {
        sendJson(res, 409, {
          error: 'This plate already has an active parking pass.',
          ticket: activePlate
        });
        return;
      }
      currentTickets.set(ticket.ticketId, ticket);
      writeTickets(currentTickets);
      sendJson(res, 201, ticket);
      return;
    }

    const parkTicketMatch = pathname.match(/^\/api\/tickets\/(AP-\d{5})\/park$/);
    if (parkTicketMatch && req.method === 'POST') {
      const session = getRequestSession(req);
      if (session?.role !== 'USER') {
        sendJson(res, 401, { error: 'Sign in as the ticket owner to claim a parking bay.' });
        return;
      }

      const input = await readJsonBody(req);
      const slotId = String(input.slotId || '').trim().toUpperCase();
      const ticketId = parkTicketMatch[1];
      const currentTickets = readTickets();
      const ticket = currentTickets.get(ticketId);
      if (!ticket) {
        sendJson(res, 404, { error: 'Ticket not found.' });
        return;
      }
      if (ticket.ownerEmail !== session.email) {
        sendJson(res, 403, { error: 'Only the ticket owner can assign its parking bay.' });
        return;
      }
      if (ticket.status !== 'BOOKED' || ticket.assignedSlot) {
        sendJson(res, 409, { error: 'This ticket is not waiting for a bay assignment.' });
        return;
      }
      if (!/^[A-Z0-9-]{1,24}$/.test(slotId)) {
        sendJson(res, 400, { error: 'The bay QR code is invalid.' });
        return;
      }

      const facility = readFacility();
      const target = facility.decks.flatMap(deck =>
        (deck.zones || []).flatMap(zone =>
          (zone.slots || [])
            .filter(slot => slot.id === slotId)
            .map(slot => ({ slot, level: deck.level }))
        )
      )[0];
      if (!target) {
        sendJson(res, 404, { error: 'This bay is not part of the current facility layout.' });
        return;
      }
      if (input.level !== undefined && Number(input.level) !== Number(target.level)) {
        sendJson(res, 400, { error: 'The bay QR code does not match the facility level.' });
        return;
      }
      if (!isSlotCompatibleWithVehicle(target.slot.type, ticket.vehicleType)) {
        sendJson(res, 409, { error: `Bay ${slotId} is not compatible with this vehicle type.` });
        return;
      }

      const sensor = readSensors().get(slotId);
      if (!sensor || sensor.status !== 'FUNCTIONING' || sensor.adminClosed) {
        sendJson(res, 409, { error: `Bay ${slotId} is closed or its sensor is unavailable.` });
        return;
      }
      const occupied = [...currentTickets.values()].some(existing =>
        existing.ticketId !== ticketId
        && existing.assignedSlot === slotId
        && ['BOOKED', 'PARKED'].includes(existing.status)
      );
      if (occupied) {
        sendJson(res, 409, { error: `Bay ${slotId} has already been assigned. Scan another available bay.` });
        return;
      }

      const now = new Date();
      const entryTime = new Date(ticket.entryTime).getTime();
      if (!Number.isFinite(entryTime)) {
        sendJson(res, 409, { error: 'This ticket has no valid gate entry time.' });
        return;
      }
      const graceExpiryTime = ticket.graceExpiryTime
        ? new Date(ticket.graceExpiryTime)
        : new Date(entryTime + PARKING_GRACE_PERIOD_MS);
      const billingStartTime = now < graceExpiryTime
        ? now.toISOString()
        : graceExpiryTime.toISOString();
      const parkedTicket = {
        ...ticket,
        assignedSlot: slotId,
        status: 'PARKED',
        parkedAt: now.toISOString(),
        graceExpiryTime: graceExpiryTime.toISOString(),
        billingStartTime
      };
      currentTickets.set(ticketId, parkedTicket);
      writeTickets(currentTickets);
      sendJson(res, 200, parkedTicket);
      return;
    }

    const ticketMatch = pathname.match(/^\/api\/tickets\/(AP-\d{5})$/);
    if (!ticketMatch) {
      sendJson(res, 404, { error: 'Ticket endpoint not found.' });
      return;
    }

    const ticketId = ticketMatch[1];
    if (req.method === 'GET') {
      const ticket = tickets.get(ticketId);
      sendJson(res, ticket ? 200 : 404, ticket || { error: 'Ticket not found.' });
      return;
    }

    if (req.method === 'PUT') {
      const existing = tickets.get(ticketId);
      if (!existing) {
        sendJson(res, 404, { error: 'Ticket not found.' });
        return;
      }
      const updates = await readJsonBody(req);
      let ticket = { ...existing, ...updates, ticketId };
      if (existing.status === 'READY' && ticket.status === 'BOOKED') {
        const entryTime = new Date();
        const graceExpiryTime = new Date(entryTime.getTime() + PARKING_GRACE_PERIOD_MS);
        ticket = {
          ...ticket,
          assignedSlot: null,
          entryTime: entryTime.toISOString(),
          graceExpiryTime: graceExpiryTime.toISOString(),
          billingStartTime: graceExpiryTime.toISOString()
        };
      }
      tickets.set(ticketId, ticket);
      writeTickets(tickets);
      sendJson(res, 200, ticket);
      return;
    }

    sendJson(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    sendJson(res, 400, { error: error.message });
  }
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url, 'http://localhost');
  if (requestUrl.pathname.startsWith('/api/')) {
    handleTicketApi(req, res, requestUrl.pathname, requestUrl.searchParams);
    return;
  }

  let safePath = requestUrl.pathname;
  if (safePath === '/' || safePath === '') {
    safePath = '/index.html';
  }

  const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  const relativePath = path.relative(PUBLIC_DIR, filePath);
  if (
    relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
    || PRIVATE_DATA_FILES.some(file => relativePath.toLowerCase().startsWith(file))
  ) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });

    const readStream = fs.createReadStream(filePath);
    readStream.pipe(res);
  });
});

// Auto-fallback if port is in use
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.warn(`[INFO] Port ${PORT} is busy, attempting next port ${PORT + 1}...`);
    PORT++;
    server.listen(PORT, '0.0.0.0');
  } else {
    console.error('Server error:', err);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const localIPs = getLocalNetworkIPs();
  
  console.log('\n======================================================');
  console.log('   🚀 PARKING SYSTEM LOCAL NETWORK SERVER IS ONLINE');
  console.log('======================================================');
  console.log(`\n  💻 On this PC (Full Webcam & Admin Access):`);
  console.log(`     http://localhost:${PORT}`);
  console.log(`     (Chrome allows camera access on localhost without HTTPS)`);

  if (localIPs.length > 0) {
    console.log(`\n  📱 On your Phone (Same Wi-Fi for Driver Pass & Map):`);
    localIPs.forEach(ip => {
      console.log(`     http://${ip.address}:${PORT}  (${ip.name})`);
    });
  }
  console.log('\n======================================================');
  console.log('  Press CTRL + C at any time to stop the server.\n');
});

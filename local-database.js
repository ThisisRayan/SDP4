const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_LOGS = 300;
const EV_BOOKING_COOLDOWN_MS = 5 * 60 * 1000;
const SUPPORTED_EV_LIFE_PROVIDERS = ['VISA', 'MASTERCARD', 'AMEX', 'BKASH', 'ROCKET', 'NAGAD', 'UPAY'];

let dataDir = __dirname;
let writeQueue = Promise.resolve();

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function enqueueWork(callback) {
  const next = writeQueue.then(callback, callback);
  writeQueue = next.catch(() => {});
  return next;
}

function readJsonFile(name, fallback) {
  const filePath = path.join(dataDir, name);
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonAtomically(name, value) {
  const filePath = path.join(dataDir, name);
  const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx'
    });
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      error.cleanupError = cleanupError;
    }
    throw error;
  }
}

function ensureJsonFile(name, defaultValue) {
  const filePath = path.join(dataDir, name);
  if (!fs.existsSync(filePath)) {
    writeJsonAtomically(name, defaultValue);
  }
}

function currentEvBookingMonth() {
  return new Date().toISOString().slice(0, 7);
}

function normalizedEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeTicketRecord(ticket) {
  if (!ticket) return null;
  const copy = { ...ticket };
  if (copy.ownerEmail) copy.ownerEmail = normalizedEmail(copy.ownerEmail);
  if (copy.plate) copy.plate = String(copy.plate).trim().toUpperCase();
  copy.isEarlyBooking = Boolean(copy.isEarlyBooking);
  copy.evBookingStatus = copy.evBookingStatus || 'NONE';
  return copy;
}

function readTicketsArray() {
  const list = readJsonFile('tickets.json', []);
  return Array.isArray(list) ? list : [];
}

function writeTicketsArray(list) {
  writeJsonAtomically('tickets.json', list);
}

function readEvLivesMap() {
  const data = readJsonFile('ev-booking-lives.json', {});
  return data && !Array.isArray(data) && typeof data === 'object' ? data : {};
}

function writeEvLivesMap(map) {
  writeJsonAtomically('ev-booking-lives.json', map);
}

function readEvPurchasesArray() {
  const list = readJsonFile('ev-life-purchases.json', []);
  return Array.isArray(list) ? list : [];
}

function writeEvPurchasesArray(list) {
  writeJsonAtomically('ev-life-purchases.json', list);
}

function ensureEvLivesRecord(livesMap, email) {
  const month = currentEvBookingMonth();
  const existing = livesMap[email];
  if (!existing) {
    livesMap[email] = { month, remaining: 3, cooldownUntil: null };
  } else if (existing.month !== month) {
    livesMap[email] = {
      month,
      remaining: 3,
      cooldownUntil: existing.cooldownUntil || null
    };
  }
  return {
    month: livesMap[email].month,
    remaining: Number(livesMap[email].remaining),
    cooldownUntil: livesMap[email].cooldownUntil || null
  };
}

function recordMissedEvBooking(livesMap, email, timeoutAt) {
  const lives = ensureEvLivesRecord(livesMap, email);
  const timeoutMs = new Date(timeoutAt).getTime();
  if (!Number.isFinite(timeoutMs)) {
    throw new Error('Cannot start EV booking cooldown without a valid booking timeout.');
  }
  const newCooldownMs = timeoutMs + EV_BOOKING_COOLDOWN_MS;
  const existingCooldownMs = lives.cooldownUntil ? new Date(lives.cooldownUntil).getTime() : 0;
  const effectiveCooldownMs = Math.max(
    Number.isFinite(existingCooldownMs) ? existingCooldownMs : 0,
    newCooldownMs
  );
  livesMap[email] = {
    month: lives.month,
    remaining: Math.max(0, lives.remaining - 1),
    cooldownUntil: new Date(effectiveCooldownMs).toISOString()
  };
}

function expireHeldTickets(tickets, livesMap) {
  const now = Date.now();
  let ticketsChanged = false;
  let livesChanged = false;

  for (const ticket of tickets) {
    if (!['READY', 'BOOKED'].includes(ticket.status) || !ticket.reservationExpiresAt) continue;
    const expiryMs = new Date(ticket.reservationExpiresAt).getTime();
    if (!Number.isFinite(expiryMs) || expiryMs > now) continue;

    if (ticket.isEarlyBooking && ticket.evBookingStatus !== 'ARRIVED') {
      recordMissedEvBooking(livesMap, normalizedEmail(ticket.ownerEmail), ticket.reservationExpiresAt);
      ticket.evBookingStatus = 'MISSED';
      livesChanged = true;
    }
    delete ticket.assignedSlot;
    delete ticket.reservationExpiresAt;
    ticket.isEarlyBooking = false;
    delete ticket.earlyBookingMinutes;
    ticketsChanged = true;
  }

  return { ticketsChanged, livesChanged };
}

function convertLegacyFacilityBayTypes(facility) {
  if (!facility || !Array.isArray(facility.decks)) return false;
  const mapping = {
    Standard: 'Sedan',
    'EV Charge': 'EV Sedan/SUV',
    'EV Sedan/EV SUV': 'EV Sedan/SUV'
  };
  let changed = false;
  for (const deck of facility.decks) {
    for (const zone of deck.zones || []) {
      for (const slot of zone.slots || []) {
        if (mapping[slot.type]) {
          slot.type = mapping[slot.type];
          changed = true;
        }
      }
    }
  }
  return changed;
}

function sortFacility(facility) {
  if (!facility || !Array.isArray(facility.decks)) return null;
  const decks = facility.decks.map(deck => ({
    level: Number(deck.level),
    zones: (deck.zones || []).map(zone => ({
      name: String(zone.name || zone.code),
      code: String(zone.code || '').toUpperCase(),
      slots: (zone.slots || []).map(slot => ({
        id: String(slot.id),
        name: String(slot.name || slot.id),
        type: String(slot.type || 'Sedan')
      })).sort((a, b) => a.id.localeCompare(b.id))
    })).sort((a, b) => a.code.localeCompare(b.code))
  })).sort((a, b) => a.level - b.level);
  return { decks };
}

function getFacilitySlotIds(facility) {
  const ids = new Set();
  for (const deck of facility?.decks || []) {
    for (const zone of deck.zones || []) {
      for (const slot of zone.slots || []) {
        if (slot.id) ids.add(slot.id);
      }
    }
  }
  return ids;
}

function isBayClaimedByOther(tickets, slotId, excludeTicketId) {
  const now = Date.now();
  return tickets.some(ticket => {
    if (ticket.ticketId === excludeTicketId || ticket.assignedSlot !== slotId) return false;
    if (ticket.status === 'PARKED') return true;
    if (!['READY', 'BOOKED'].includes(ticket.status)) return false;
    if (!ticket.reservationExpiresAt) return true;
    const expiry = new Date(ticket.reservationExpiresAt).getTime();
    return !Number.isFinite(expiry) || expiry > now;
  });
}

function decimalToMinorUnits(value) {
  const match = String(value).trim().match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!match) throw new Error(`Invalid monetary amount: ${value}`);
  const fraction = (match[3] || '').padEnd(2, '0').slice(0, 2);
  const amount = BigInt(match[2]) * 100n + BigInt(fraction || '0');
  return match[1] === '-' ? -amount : amount;
}

function minorUnitsToDecimal(value) {
  const sign = value < 0n ? '-' : '';
  const absoluteValue = value < 0n ? -value : value;
  return `${sign}${absoluteValue / 100n}.${String(absoluteValue % 100n).padStart(2, '0')}`;
}

async function initializeDatabase(options = {}) {
  dataDir = options.dataDirectory || __dirname;
  ensureJsonFile('tickets.json', []);
  ensureJsonFile('sensors.json', []);
  ensureJsonFile('logs.json', []);
  ensureJsonFile('profiles.json', {});
  ensureJsonFile('accounts.json', {});
  ensureJsonFile('system-settings.json', { demoAccountsEnabled: true });
  ensureJsonFile('ev-booking-lives.json', {});
  ensureJsonFile('ev-life-purchases.json', []);

  const facility = readJsonFile('facility.json', null);
  if (facility && convertLegacyFacilityBayTypes(facility)) {
    writeJsonAtomically('facility.json', facility);
  }
}

async function closeDatabase() {
  await writeQueue;
}

async function readTickets() {
  return enqueueWork(() => {
    const tickets = readTicketsArray();
    const livesMap = readEvLivesMap();
    const { ticketsChanged, livesChanged } = expireHeldTickets(tickets, livesMap);
    if (ticketsChanged) writeTicketsArray(tickets);
    if (livesChanged) writeEvLivesMap(livesMap);

    const sorted = [...tickets]
      .map(normalizeTicketRecord)
      .sort((a, b) => String(a.ticketId).localeCompare(String(b.ticketId)));
    return new Map(sorted.map(ticket => [ticket.ticketId, ticket]));
  });
}

async function saveTicket(ticket) {
  return enqueueWork(() => {
    const tickets = readTicketsArray();
    const normalized = normalizeTicketRecord(ticket);
    const index = tickets.findIndex(item => item.ticketId === normalized.ticketId);
    if (index >= 0) tickets[index] = normalized;
    else tickets.push(normalized);
    writeTicketsArray(tickets);
  });
}

async function reserveBay(ticketId, ownerEmail, slotId, expiresAt, earlyBooking = false, durationMinutes = 5) {
  return enqueueWork(() => {
    const email = normalizedEmail(ownerEmail);
    const tickets = readTicketsArray();
    const livesMap = readEvLivesMap();
    let { ticketsChanged, livesChanged } = expireHeldTickets(tickets, livesMap);

    const index = tickets.findIndex(item => item.ticketId === ticketId);
    if (index < 0) {
      if (ticketsChanged) writeTicketsArray(tickets);
      if (livesChanged) writeEvLivesMap(livesMap);
      throw httpError(404, 'Ticket not found.');
    }

    const ticket = normalizeTicketRecord(tickets[index]);
    if (ticket.ownerEmail !== email) {
      throw httpError(403, 'Only the ticket owner can reserve its parking bay.');
    }

    const profiles = readJsonFile('profiles.json', {});
    const profile = profiles[email] || {};
    if (earlyBooking) {
      const bookingType = String(ticket.bookingType || (/^EV\b/i.test(ticket.vehicleType) ? 'EV_CHARGING' : 'RESERVE')).toUpperCase();
      if (
        ticket.status !== 'READY'
        || bookingType !== 'EV_CHARGING'
        || !/^EV\s+(SUV|SEDAN|MOTORCYCLE)$/i.test(String(ticket.vehicleType || ''))
        || !profile.evEarlyBookingEnabled
      ) {
        throw httpError(409, 'Enable EV early booking in your profile and use an EV charging pass.');
      }
      if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 20) {
        throw httpError(400, 'EV booking arrival window must be between 1 and 20 minutes.');
      }
    } else if (ticket.status !== 'BOOKED') {
      throw httpError(409, 'Enter through the gate before reserving a bay.');
    }

    const now = Date.now();
    const currentExpiry = new Date(ticket.reservationExpiresAt).getTime();
    const holdActive = Number.isFinite(currentExpiry) && currentExpiry > now;
    if (ticket.assignedSlot && holdActive) {
      if (ticket.assignedSlot === slotId) {
        if (ticketsChanged) writeTicketsArray(tickets);
        if (livesChanged) writeEvLivesMap(livesMap);
        return ticket;
      }
      throw httpError(
        409,
        `Bay ${ticket.assignedSlot} is already reserved. Wait for its five-minute hold to expire before choosing another bay.`
      );
    }
    if (ticket.assignedSlot && !holdActive) {
      if (ticket.isEarlyBooking) {
        throw httpError(409, 'Your EV booking expired. Refresh your bay map and check your remaining lives before booking again.');
      }
      delete ticket.assignedSlot;
      delete ticket.reservationExpiresAt;
      ticket.isEarlyBooking = false;
      delete ticket.earlyBookingMinutes;
    }

    if (earlyBooking) {
      const beforeLives = JSON.stringify(livesMap[email] || null);
      const lives = ensureEvLivesRecord(livesMap, email);
      if (JSON.stringify(livesMap[email]) !== beforeLives) livesChanged = true;
      if (lives.remaining <= 0) {
        if (ticketsChanged) writeTicketsArray(tickets);
        if (livesChanged) writeEvLivesMap(livesMap);
        throw httpError(409, 'You have used all 3 EV early-booking lives this month. They reset next month.');
      }
      const cooldownUntil = new Date(lives.cooldownUntil).getTime();
      if (Number.isFinite(cooldownUntil) && cooldownUntil > now) {
        if (ticketsChanged) writeTicketsArray(tickets);
        if (livesChanged) writeEvLivesMap(livesMap);
        const remainingSeconds = Math.ceil((cooldownUntil - now) / 1000);
        const remainingMinutes = Math.floor(remainingSeconds / 60);
        const seconds = remainingSeconds % 60;
        const waitTime = remainingMinutes > 0 ? `${remainingMinutes}m ${seconds}s` : `${seconds}s`;
        throw httpError(429, `An EV booking timeout put your account on cooldown. Try again in ${waitTime}.`);
      }
    }

    if (isBayClaimedByOther(tickets, slotId, ticketId)) {
      throw httpError(409, `Bay ${slotId} has already been reserved. Choose another available bay.`);
    }

    ticket.assignedSlot = slotId;
    ticket.reservationExpiresAt = expiresAt;
    ticket.isEarlyBooking = earlyBooking;
    if (earlyBooking) {
      ticket.earlyBookingMinutes = durationMinutes;
      ticket.evBookingStatus = 'ACTIVE';
    } else {
      delete ticket.earlyBookingMinutes;
    }

    tickets[index] = ticket;
    writeTicketsArray(tickets);
    if (livesChanged) writeEvLivesMap(livesMap);
    return ticket;
  });
}

async function parkTicket(ticketId, ownerEmail, slotId, now, gracePeriodMs) {
  return enqueueWork(() => {
    const email = normalizedEmail(ownerEmail);
    const tickets = readTicketsArray();
    const livesMap = readEvLivesMap();
    let livesChanged = false;

    const index = tickets.findIndex(item => item.ticketId === ticketId);
    if (index < 0) throw httpError(404, 'Ticket not found.');

    const ticket = normalizeTicketRecord(tickets[index]);
    if (ticket.ownerEmail !== email) {
      throw httpError(403, 'Only the ticket owner can assign its parking bay.');
    }
    if (ticket.status !== 'BOOKED') {
      throw httpError(409, 'This ticket is not waiting for a bay assignment.');
    }

    const holdExpiry = new Date(ticket.reservationExpiresAt).getTime();
    const holdActive = Number.isFinite(holdExpiry) && holdExpiry > now.getTime();
    if (ticket.isEarlyBooking && !holdActive) {
      if (ticket.evBookingStatus !== 'ARRIVED') {
        recordMissedEvBooking(livesMap, email, ticket.reservationExpiresAt);
        livesChanged = true;
        ticket.evBookingStatus = 'MISSED';
      }
      ticket.isEarlyBooking = false;
      delete ticket.earlyBookingMinutes;
    }

    if (ticket.assignedSlot && ticket.assignedSlot !== slotId && holdActive) {
      throw httpError(409, `Your ticket has Bay ${ticket.assignedSlot} reserved. Scan that bay's QR code instead.`);
    }

    if (isBayClaimedByOther(tickets, slotId, ticketId)) {
      throw httpError(409, `Bay ${slotId} has already been assigned. Scan another available bay.`);
    }

    const entryTime = new Date(ticket.entryTime).getTime();
    if (!Number.isFinite(entryTime)) {
      throw httpError(409, 'This ticket has no valid gate entry time.');
    }
    const graceExpiryTime = ticket.graceExpiryTime
      ? new Date(ticket.graceExpiryTime)
      : new Date(entryTime + gracePeriodMs);

    const parkedTicket = {
      ...ticket,
      assignedSlot: slotId,
      status: 'PARKED',
      isEarlyBooking: false,
      evBookingStatus: ticket.isEarlyBooking && holdActive ? 'ARRIVED' : ticket.evBookingStatus,
      parkedAt: now.toISOString(),
      graceExpiryTime: graceExpiryTime.toISOString(),
      billingStartTime: now < graceExpiryTime ? now.toISOString() : graceExpiryTime.toISOString()
    };
    delete parkedTicket.reservationExpiresAt;
    delete parkedTicket.earlyBookingMinutes;

    tickets[index] = parkedTicket;
    writeTicketsArray(tickets);
    if (livesChanged) writeEvLivesMap(livesMap);
    return parkedTicket;
  });
}

async function readSensors() {
  return enqueueWork(() => {
    const list = readJsonFile('sensors.json', []);
    return new Map((Array.isArray(list) ? list : []).map(sensor => [sensor.id, sensor]));
  });
}

async function addSensors(sensorList) {
  return enqueueWork(() => {
    const facility = readJsonFile('facility.json', null);
    const validSlotIds = getFacilitySlotIds(facility);
    const sensors = readJsonFile('sensors.json', []);
    const byId = new Map((Array.isArray(sensors) ? sensors : []).map(s => [s.id, s]));

    for (const sensor of sensorList) {
      const slotId = sensor.slotId || sensor.id;
      if (!validSlotIds.has(slotId)) {
        throw httpError(409, `Parking bay ${slotId} is not configured in the facility.`);
      }
      if (!byId.has(sensor.id)) {
        byId.set(sensor.id, {
          id: sensor.id,
          type: sensor.type || 'ULTRASONIC',
          name: sensor.name || sensor.id,
          slotId,
          status: sensor.status || 'FUNCTIONING',
          adminClosed: sensor.adminClosed === true
        });
      }
    }
    writeJsonAtomically('sensors.json', [...byId.values()]);
  });
}

async function saveSensor(sensor) {
  return enqueueWork(() => {
    const facility = readJsonFile('facility.json', null);
    const validSlotIds = getFacilitySlotIds(facility);
    const slotId = sensor.slotId || sensor.id;
    if (!validSlotIds.has(slotId)) {
      throw httpError(409, `Parking bay ${slotId} is not configured in the facility.`);
    }
    const sensors = readJsonFile('sensors.json', []);
    const list = Array.isArray(sensors) ? sensors : [];
    const normalized = {
      id: sensor.id,
      type: sensor.type || 'ULTRASONIC',
      name: sensor.name || sensor.id,
      slotId,
      status: sensor.status || 'FUNCTIONING',
      adminClosed: sensor.adminClosed === true
    };
    const index = list.findIndex(item => item.id === sensor.id);
    if (index >= 0) list[index] = normalized;
    else list.push(normalized);
    writeJsonAtomically('sensors.json', list);
  });
}

async function deleteSensors(sensorIds) {
  if (!sensorIds.length) return;
  return enqueueWork(() => {
    const removeSet = new Set(sensorIds);
    const sensors = readJsonFile('sensors.json', []);
    const retained = (Array.isArray(sensors) ? sensors : []).filter(s => !removeSet.has(s.id));
    writeJsonAtomically('sensors.json', retained);
  });
}

async function readFacility() {
  return enqueueWork(() => {
    const facility = readJsonFile('facility.json', null);
    return sortFacility(facility);
  });
}

async function writeFacility(facility) {
  return enqueueWork(() => {
    const normalized = sortFacility(facility) || { decks: [] };
    writeJsonAtomically('facility.json', normalized);
    const validSlotIds = getFacilitySlotIds(normalized);
    const sensors = readJsonFile('sensors.json', []);
    if (Array.isArray(sensors)) {
      const retained = sensors.filter(sensor => validSlotIds.has(sensor.slotId || sensor.id));
      if (retained.length !== sensors.length) {
        writeJsonAtomically('sensors.json', retained);
      }
    }
  });
}

async function readLogs() {
  return enqueueWork(() => {
    const logs = readJsonFile('logs.json', []);
    return Array.isArray(logs) ? logs : [];
  });
}

async function appendLog(entry) {
  return enqueueWork(() => {
    const logs = readJsonFile('logs.json', []);
    const list = Array.isArray(logs) ? logs : [];
    const lastId = list.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0);
    const log = { ...entry, id: lastId + 1 };
    list.push(log);
    writeJsonAtomically('logs.json', list.slice(-MAX_LOGS));
    return log;
  });
}

async function replaceLogs(logs) {
  return enqueueWork(() => {
    writeJsonAtomically('logs.json', (Array.isArray(logs) ? logs : []).slice(-MAX_LOGS));
  });
}

async function readProfiles() {
  return enqueueWork(() => {
    const profiles = readJsonFile('profiles.json', {});
    return profiles && !Array.isArray(profiles) && typeof profiles === 'object' ? profiles : {};
  });
}

async function saveProfile(profile) {
  return enqueueWork(() => {
    const profiles = readJsonFile('profiles.json', {});
    const email = normalizedEmail(profile.email);
    profiles[email] = { ...profile, email };
    writeJsonAtomically('profiles.json', profiles);
  });
}

async function readAccounts() {
  return enqueueWork(() => {
    const accounts = readJsonFile('accounts.json', {});
    const result = {};
    for (const [key, account] of Object.entries(accounts || {})) {
      const email = normalizedEmail(account.email || key);
      result[email] = {
        ...account,
        email,
        approvalStatus: account.role === 'USER'
          ? (account.approvalStatus || 'APPROVED')
          : account.approvalStatus
      };
    }
    return result;
  });
}

async function createAccountWithProfile(account, profile) {
  return enqueueWork(() => {
    const accounts = readJsonFile('accounts.json', {});
    const email = normalizedEmail(account.email);
    if (accounts[email]) return false;

    const storedAccount = {
      ...account,
      email,
      approvalStatus: account.role === 'USER' ? 'PENDING' : undefined
    };
    if (storedAccount.approvalStatus === undefined) delete storedAccount.approvalStatus;
    accounts[email] = storedAccount;
    writeJsonAtomically('accounts.json', accounts);

    const profiles = readJsonFile('profiles.json', {});
    profiles[email] = { ...profile, email };
    writeJsonAtomically('profiles.json', profiles);
    return true;
  });
}

function isDriverInRecords(accounts, profiles, email) {
  const account = accounts[email];
  const profile = profiles[email];
  if (!account && !profile) return false;
  if (account?.role === 'ADMIN' || profile?.role === 'ADMIN') return false;
  return true;
}

async function readEvBookingLives(email) {
  return enqueueWork(() => {
    const targetEmail = normalizedEmail(email);
    const accounts = readJsonFile('accounts.json', {});
    const profiles = readJsonFile('profiles.json', {});
    if (!isDriverInRecords(accounts, profiles, targetEmail)) {
      throw httpError(404, 'Driver account not found.');
    }
    const livesMap = readEvLivesMap();
    const before = JSON.stringify(livesMap[targetEmail] || null);
    const lives = ensureEvLivesRecord(livesMap, targetEmail);
    if (JSON.stringify(livesMap[targetEmail]) !== before) {
      writeEvLivesMap(livesMap);
    }
    return lives;
  });
}

async function purchaseEvBookingLives(email, purchaseId, paymentProvider) {
  const targetEmail = normalizedEmail(email);
  const normalizedPurchaseId = String(purchaseId || '').trim();
  const provider = String(paymentProvider || '').trim().toUpperCase();

  if (!/^[A-Za-z0-9_-]{16,64}$/.test(normalizedPurchaseId)) {
    throw httpError(400, 'A valid purchase request ID is required.');
  }
  if (!SUPPORTED_EV_LIFE_PROVIDERS.includes(provider)) {
    throw httpError(400, 'Choose a supported card or mobile financial service provider.');
  }

  return enqueueWork(() => {
    const accounts = readJsonFile('accounts.json', {});
    const profiles = readJsonFile('profiles.json', {});
    if (!isDriverInRecords(accounts, profiles, targetEmail)) {
      throw httpError(404, 'Driver account not found.');
    }
    const profile = profiles[targetEmail] || {};
    if (!/^EV\s+(SUV|SEDAN|MOTORCYCLE)$/i.test(String(profile.vehicleType || ''))) {
      throw httpError(403, 'EV booking-life top-ups are available only for EV drivers.');
    }

    const purchases = readEvPurchasesArray();
    const livesMap = readEvLivesMap();
    const existing = purchases.find(item => item.purchaseId === normalizedPurchaseId);
    if (existing) {
      if (existing.email !== targetEmail || existing.paymentProvider !== provider) {
        throw httpError(409, 'This purchase request was already used.');
      }
      const lives = ensureEvLivesRecord(livesMap, targetEmail);
      return {
        ...lives,
        purchase: {
          purchaseId: existing.purchaseId,
          livesAdded: Number(existing.livesAdded),
          amount: Number(existing.amount),
          paymentMethod: 'ONLINE',
          paymentProvider: existing.paymentProvider,
          transactionId: existing.transactionId,
          replayed: true
        }
      };
    }

    const lives = ensureEvLivesRecord(livesMap, targetEmail);
    if (lives.remaining !== 0) {
      throw httpError(409, 'You can restore booking lives only after all three monthly lives are used.');
    }

    const transactionId = `DEMO-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    purchases.push({
      purchaseId: normalizedPurchaseId,
      email: targetEmail,
      month: lives.month,
      livesAdded: 3,
      amount: 100.0,
      paymentMethod: 'ONLINE',
      paymentProvider: provider,
      paymentStatus: 'PAID',
      paidAt: new Date().toISOString(),
      transactionId
    });
    writeEvPurchasesArray(purchases);

    livesMap[targetEmail] = {
      ...lives,
      remaining: 3
    };
    writeEvLivesMap(livesMap);

    return {
      ...lives,
      remaining: 3,
      purchase: {
        purchaseId: normalizedPurchaseId,
        livesAdded: 3,
        amount: 100,
        paymentMethod: 'ONLINE',
        paymentProvider: provider,
        transactionId,
        replayed: false
      }
    };
  });
}

async function readAdminRevenueReport() {
  return enqueueWork(() => {
    const tickets = readTicketsArray();
    const purchases = readEvPurchasesArray();

    const parkingEntries = tickets
      .filter(ticket => ticket.paymentStatus === 'PAID' && Number(ticket.totalFare) > 0)
      .map(ticket => ({
        source: 'PARKING',
        referenceId: ticket.ticketId,
        paymentId: `PAY-${ticket.ticketId}`,
        amountMinor: decimalToMinorUnits(Number(ticket.totalFare).toFixed(2)),
        paidAt: ticket.paidAt || ticket.exitTime || null,
        paymentMethod: ticket.paymentMethod || '',
        paymentProvider: ticket.paymentProvider || '',
        transactionId: ticket.transactionId || ''
      }));

    const lifeEntries = purchases
      .filter(purchase => purchase.paymentStatus === 'PAID' && Number(purchase.amount) > 0)
      .map(purchase => ({
        source: 'EV_LIFE_TOP_UP',
        referenceId: purchase.purchaseId,
        livesAdded: Number(purchase.livesAdded),
        amountMinor: decimalToMinorUnits(Number(purchase.amount).toFixed(2)),
        paidAt: purchase.paidAt || null,
        paymentMethod: purchase.paymentMethod || '',
        paymentProvider: purchase.paymentProvider || '',
        transactionId: purchase.transactionId || ''
      }));

    const entries = [...parkingEntries, ...lifeEntries].sort((first, second) => {
      const firstDate = first.paidAt ? new Date(first.paidAt).getTime() : 0;
      const secondDate = second.paidAt ? new Date(second.paidAt).getTime() : 0;
      return secondDate - firstDate;
    });

    let parkingTotal = 0n;
    let lifePurchaseTotal = 0n;
    const currentMonth = new Date();
    const monthlyTotals = new Map();
    for (let offset = 11; offset >= 0; offset -= 1) {
      const monthDate = new Date(Date.UTC(
        currentMonth.getUTCFullYear(),
        currentMonth.getUTCMonth() - offset,
        1
      ));
      const month = monthDate.toISOString().slice(0, 7);
      monthlyTotals.set(month, { month, parking: 0n, evLifeTopups: 0n });
    }

    for (const entry of entries) {
      if (entry.source === 'PARKING') parkingTotal += entry.amountMinor;
      else lifePurchaseTotal += entry.amountMinor;

      if (!entry.paidAt) continue;
      const month = String(entry.paidAt).slice(0, 7);
      const totals = monthlyTotals.get(month);
      if (!totals) continue;
      if (entry.source === 'PARKING') totals.parking += entry.amountMinor;
      else totals.evLifeTopups += entry.amountMinor;
    }

    return {
      totals: {
        parking: minorUnitsToDecimal(parkingTotal),
        evLifeTopups: minorUnitsToDecimal(lifePurchaseTotal),
        total: minorUnitsToDecimal(parkingTotal + lifePurchaseTotal)
      },
      monthly: Array.from(monthlyTotals.values()).map(month => ({
        month: month.month,
        parking: minorUnitsToDecimal(month.parking),
        evLifeTopups: minorUnitsToDecimal(month.evLifeTopups)
      })),
      entries: entries.map(({ amountMinor, ...entry }) => ({
        ...entry,
        amount: minorUnitsToDecimal(amountMinor)
      }))
    };
  });
}

async function readAdminUsers() {
  return enqueueWork(() => {
    const accounts = readJsonFile('accounts.json', {});
    const profiles = readJsonFile('profiles.json', {});
    const emails = new Set();

    for (const [email, account] of Object.entries(accounts || {})) {
      if (account?.role === 'USER') emails.add(normalizedEmail(email));
    }
    for (const [email, profile] of Object.entries(profiles || {})) {
      const key = normalizedEmail(email);
      if (profile?.role !== 'ADMIN' && accounts[key]?.role !== 'ADMIN') {
        emails.add(key);
      }
    }

    const statusOrder = { PENDING: 0, APPROVED: 1, DEACTIVATED: 2 };
    return [...emails].map(email => {
      const account = accounts[email] || {};
      const profile = profiles[email] || {};
      return {
        email,
        fullName: profile.fullName || account.name || email.split('@')[0],
        phone: profile.phone || '',
        driverLicenseNumber: profile.driverLicenseNumber || '',
        nidNumber: profile.nidNumber || '',
        manufacturer: profile.manufacturer || '',
        vehicleType: profile.vehicleType || '',
        evEarlyBookingEnabled: Boolean(profile.evEarlyBookingEnabled),
        notes: profile.notes || '',
        approvalStatus: account.approvalStatus || 'APPROVED'
      };
    }).sort((a, b) => {
      const rankDiff = (statusOrder[a.approvalStatus] ?? 9) - (statusOrder[b.approvalStatus] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      return String(a.fullName).localeCompare(String(b.fullName)) || a.email.localeCompare(b.email);
    });
  });
}

async function setUserApprovalStatus(email, approvalStatus) {
  if (!['APPROVED', 'DEACTIVATED'].includes(approvalStatus)) {
    throw httpError(400, 'User status must be APPROVED or DEACTIVATED.');
  }
  return enqueueWork(() => {
    const targetEmail = normalizedEmail(email);
    const accounts = readJsonFile('accounts.json', {});
    if (!accounts[targetEmail] || accounts[targetEmail].role !== 'USER') {
      throw httpError(404, 'Driver account not found.');
    }
    accounts[targetEmail] = { ...accounts[targetEmail], approvalStatus };
    writeJsonAtomically('accounts.json', accounts);
    return approvalStatus;
  });
}

async function deleteUserAccount(email) {
  const targetEmail = normalizedEmail(email);
  return enqueueWork(() => {
    const accounts = readJsonFile('accounts.json', {});
    const profiles = readJsonFile('profiles.json', {});
    const tickets = readTicketsArray();
    const livesMap = readEvLivesMap();
    const purchases = readEvPurchasesArray();

    const userTickets = tickets.filter(t => normalizedEmail(t.ownerEmail) === targetEmail);
    if (userTickets.some(t => t.status !== 'CHECKED_OUT')) {
      throw httpError(409, 'Finish or settle this user’s active pass before permanently deleting the account.');
    }

    const hadAccount = Boolean(accounts[targetEmail] || profiles[targetEmail]);
    delete accounts[targetEmail];
    delete profiles[targetEmail];
    const hadLives = Object.prototype.hasOwnProperty.call(livesMap, targetEmail);
    delete livesMap[targetEmail];

    const retainedTickets = tickets.filter(t => normalizedEmail(t.ownerEmail) !== targetEmail);
    const retainedPurchases = purchases.filter(p => normalizedEmail(p.email) !== targetEmail);

    writeJsonAtomically('accounts.json', accounts);
    writeJsonAtomically('profiles.json', profiles);
    writeTicketsArray(retainedTickets);
    writeEvLivesMap(livesMap);
    writeEvPurchasesArray(retainedPurchases);

    return {
      accountDeleted: hadAccount,
      counts: {
        payments: userTickets.filter(t => t.paymentStatus || t.paymentMethod || t.transactionId).length,
        evBookingLifePurchases: purchases.length - retainedPurchases.length,
        parking: userTickets.length,
        bookings: userTickets.length,
        evBookingLives: hadLives ? 1 : 0,
        vehicles: hadAccount ? 1 : 0,
        users: hadAccount ? 1 : 0
      },
      legacyBackupRecordsRemoved: {
        accounts: hadAccount ? 1 : 0,
        profiles: hadAccount ? 1 : 0,
        tickets: userTickets.length
      }
    };
  });
}

async function readSystemSettings() {
  return enqueueWork(() => {
    const settings = readJsonFile('system-settings.json', { demoAccountsEnabled: false });
    return { demoAccountsEnabled: settings?.demoAccountsEnabled === true };
  });
}

async function writeSystemSettings(settings) {
  return enqueueWork(() => {
    writeJsonAtomically('system-settings.json', {
      demoAccountsEnabled: settings?.demoAccountsEnabled === true
    });
  });
}

module.exports = {
  initializeDatabase,
  closeDatabase,
  readTickets,
  saveTicket,
  reserveBay,
  parkTicket,
  readSensors,
  addSensors,
  saveSensor,
  deleteSensors,
  readFacility,
  writeFacility,
  readLogs,
  appendLog,
  replaceLogs,
  readProfiles,
  readEvBookingLives,
  readAdminRevenueReport,
  purchaseEvBookingLives,
  readAdminUsers,
  setUserApprovalStatus,
  deleteUserAccount,
  saveProfile,
  readAccounts,
  createAccountWithProfile,
  readSystemSettings,
  writeSystemSettings
};

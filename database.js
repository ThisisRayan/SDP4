const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const localDatabase = require('./local-database');

const MIGRATION_KEY = 'legacy-json-import-v1';
const NORMALIZED_MIGRATION_KEY = 'normalized-user-schema-v1';
const PROFILE_NOTES_MIGRATION_KEY = 'normalized-profile-notes-v1';
const PARKING_TABLE_MIGRATION_KEY = 'single-parking-table-v1';
const FACILITY_LAYOUT_MIGRATION_KEY = 'facility-layout-v1';
const FACILITY_INFORMATION_TABLE = '`Facility_Information`';
const LEGACY_FACILITY_INFORMATION_TABLE = '`facility_information_legacy_v1`';
const MAX_LOGS = 300;
const EV_BOOKING_COOLDOWN_MS = 5 * 60 * 1000;
let pool;
let expiredTicketCleanupPromise = null;
let useLocalDatabase = false;

function parseJson(value) {
  if (Buffer.isBuffer(value)) value = value.toString('utf8');
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function jsonParameter(value) {
  return JSON.stringify(value);
}

function sqlDate(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function transaction(callback) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function currentEvBookingMonth() {
  return new Date().toISOString().slice(0, 7);
}

async function ensureEvBookingLives(connection, userId) {
  const monthKey = currentEvBookingMonth();
  await connection.execute(
    `INSERT INTO ev_booking_lives (user_id, month_key, lives_remaining)
     VALUES (?, ?, 3)
     ON DUPLICATE KEY UPDATE
       lives_remaining = IF(month_key <> VALUES(month_key), 3, lives_remaining),
       month_key = VALUES(month_key)`,
    [userId, monthKey]
  );
  const [rows] = await connection.execute(
    'SELECT month_key, lives_remaining, cooldown_until FROM ev_booking_lives WHERE user_id = ? FOR UPDATE',
    [userId]
  );
  return {
    month: rows[0].month_key,
    remaining: Number(rows[0].lives_remaining),
    cooldownUntil: rows[0].cooldown_until
      ? new Date(rows[0].cooldown_until).toISOString()
      : null
  };
}

async function loseEvBookingLife(connection, userId) {
  const lives = await ensureEvBookingLives(connection, userId);
  if (lives.remaining > 0) {
    await connection.execute(
      'UPDATE ev_booking_lives SET lives_remaining = GREATEST(lives_remaining - 1, 0) WHERE user_id = ?',
      [userId]
    );
  }
}

async function recordMissedEvBooking(connection, userId, timeoutAt) {
  await loseEvBookingLife(connection, userId);
  const timeoutMs = new Date(timeoutAt).getTime();
  if (!Number.isFinite(timeoutMs)) {
    throw new Error('Cannot start EV booking cooldown without a valid booking timeout.');
  }
  const cooldownUntil = new Date(timeoutMs + EV_BOOKING_COOLDOWN_MS);
  await connection.execute(
    `UPDATE ev_booking_lives
     SET cooldown_until = GREATEST(COALESCE(cooldown_until, ?), ?)
     WHERE user_id = ?`,
    [cooldownUntil, cooldownUntil, userId]
  );
}

async function upsertTicket(connection, ticket) {
  await connection.execute(
    `INSERT INTO parking_tickets
      (ticket_id, owner_email, plate, status, assigned_slot, reservation_expires_at, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE owner_email = VALUES(owner_email), plate = VALUES(plate),
       status = VALUES(status), assigned_slot = VALUES(assigned_slot),
       reservation_expires_at = VALUES(reservation_expires_at), payload = VALUES(payload)`,
    [
      ticket.ticketId,
      String(ticket.ownerEmail || '').toLowerCase(),
      String(ticket.plate || ''),
      String(ticket.status || ''),
      ticket.assignedSlot || null,
      sqlDate(ticket.reservationExpiresAt),
      jsonParameter(ticket)
    ]
  );
}

async function upsertJsonRows(connection, table, keyColumn, payloadColumn, rows) {
  for (const [key, payload] of rows) {
    await connection.execute(
      `INSERT INTO ${table} (${keyColumn}, ${payloadColumn}) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE ${payloadColumn} = VALUES(${payloadColumn})`,
      [key, jsonParameter(payload)]
    );
  }
}

async function getMigrationCompletedAt(connection, migrationKey, forUpdate = false) {
  const [rows] = await connection.execute(
    `SELECT completed_at FROM parking_migrations
     WHERE migration_key = ?${forUpdate ? ' FOR UPDATE' : ''}`,
    [migrationKey]
  );
  return rows[0]?.completed_at || null;
}

async function markMigrationComplete(connection, migrationKey) {
  await connection.execute(
    'UPDATE parking_migrations SET completed_at = UTC_TIMESTAMP(3) WHERE migration_key = ?',
    [migrationKey]
  );
}

async function lockDatabaseRecord(connection, lockName) {
  const [rows] = await connection.execute(
    'SELECT lock_name FROM parking_locks WHERE lock_name = ? FOR UPDATE',
    [lockName]
  );
  if (!rows[0]) throw new Error(`Missing database lock: ${lockName}.`);
}

async function upsertFacilityGroup(connection, group) {
  await connection.execute(
    `INSERT INTO ${FACILITY_INFORMATION_TABLE}
      (deck_level, zone_code, zone_name, bay_type, number_of_bays, bays)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE zone_name = VALUES(zone_name),
       number_of_bays = VALUES(number_of_bays), bays = VALUES(bays)`,
    [
      group.level,
      group.code,
      group.zoneName,
      group.bayType,
      group.bays.length,
      jsonParameter(group.bays)
    ]
  );
}

function buildFacilityGroups(facility) {
  const groups = new Map();
  const bayIds = new Set();
  const addGroup = (level, code, zoneName, bayType) => {
    const key = `${level}\u0000${code}\u0000${bayType}`;
    if (!groups.has(key)) {
      groups.set(key, { level, code, zoneName, bayType, bays: [] });
    }
    return groups.get(key);
  };

  for (const deck of facility?.decks || []) {
    const level = Number(deck.level);
    const zones = deck.zones || [];
    if (!zones.length) addGroup(level, '', '', '');
    for (const zone of zones) {
      const code = String(zone.code || '').slice(0, 4).toUpperCase();
      const zoneName = String(zone.name || code).slice(0, 40);
      const byType = new Map();
      for (const slot of zone.slots || []) {
        const id = String(slot.id || '');
        if (!id) throw new Error(`A facility bay on level ${level} is missing its ID.`);
        const type = String(slot.type || 'Sedan').slice(0, 48);
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push({ id, name: String(slot.name || id).slice(0, 40) });
        bayIds.add(id);
      }
      if (!byType.size) addGroup(level, code, zoneName, '');
      for (const [bayType, bays] of byType) {
        addGroup(level, code, zoneName, bayType).bays.push(...bays);
      }
    }
  }
  return { groups: [...groups.values()], bayIds };
}

function facilityFromTypedRecords(records) {
  const decksByLevel = new Map();
  const zonesByKey = new Map();
  const ensureDeck = level => {
    const numericLevel = Number(level);
    if (!decksByLevel.has(numericLevel)) {
      decksByLevel.set(numericLevel, { level: numericLevel, zones: [] });
      zonesByKey.set(numericLevel, new Map());
    }
    return decksByLevel.get(numericLevel);
  };
  const ensureZone = (level, code, name) => {
    const deck = ensureDeck(level);
    const zoneMap = zonesByKey.get(Number(level));
    if (!zoneMap.has(code)) {
      const zone = { code, name: name || code, slots: [] };
      zoneMap.set(code, zone);
      deck.zones.push(zone);
    } else if (name) {
      zoneMap.get(code).name = name;
    }
    return zoneMap.get(code);
  };

  for (const record of records) {
    const payload = parseJson(record.payload);
    if (!payload) continue;
    if (record.record_type === 'level') {
      ensureDeck(payload.level);
    } else if (record.record_type === 'zone') {
      ensureZone(Number(payload.level), String(payload.code), String(payload.name || payload.code));
    } else if (record.record_type === 'slot') {
      const level = Number(payload.level);
      const code = String(payload.zoneCode || 'ZONE');
      ensureZone(level, code, code).slots.push({
        id: String(payload.id || record.record_key),
        name: String(payload.name || payload.id || record.record_key),
        type: String(payload.type || 'Sedan')
      });
    }
  }
  return { decks: [...decksByLevel.values()] };
}

async function migrateExistingFacilityInformation() {
  const legacyExists = await tableExists('facility_information_legacy_v1');
  if (await tableExists('Facility_Information') &&
      await columnExists('Facility_Information', 'record_type')) {
    if (legacyExists) {
      throw new Error('Both current and legacy Facility_Information tables exist; refusing to overwrite either.');
    }
    await pool.query(
      `RENAME TABLE ${FACILITY_INFORMATION_TABLE} TO ${LEGACY_FACILITY_INFORMATION_TABLE}`
    );
  }

  await pool.query(
    `CREATE TABLE IF NOT EXISTS ${FACILITY_INFORMATION_TABLE} (
      deck_level SMALLINT NOT NULL,
      zone_code VARCHAR(4) NOT NULL,
      zone_name VARCHAR(40) NOT NULL,
      bay_type VARCHAR(48) NOT NULL,
      number_of_bays SMALLINT UNSIGNED NOT NULL,
      bays JSON NOT NULL,
      PRIMARY KEY (deck_level, zone_code, bay_type)
    )`
  );

  if (await tableExists('facility_information_legacy_v1')) {
    await transaction(async connection => {
      const [records] = await connection.query(
        `SELECT record_type, record_key, sort_order, payload, completed_at
         FROM ${LEGACY_FACILITY_INFORMATION_TABLE}`
      );
      for (const row of records) {
        const payload = parseJson(row.payload);
        if (row.record_type === 'lock') {
          await connection.execute('INSERT IGNORE INTO parking_locks (lock_name) VALUES (?)', [row.record_key]);
        } else if (row.record_type === 'migration') {
          await connection.execute(
            `INSERT INTO parking_migrations (migration_key, completed_at) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE completed_at =
               COALESCE(parking_migrations.completed_at, VALUES(completed_at))`,
            [row.record_key, row.completed_at]
          );
        } else if (row.record_type === 'system_setting') {
          await connection.execute(
            `INSERT INTO parking_system_settings (settings_id, payload) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
            [Number(row.record_key), jsonParameter(payload)]
          );
        } else if (row.record_type === 'log') {
          await connection.execute(
            'INSERT IGNORE INTO system_logs (log_id, payload) VALUES (?, ?)',
            [Number(row.sort_order || row.record_key), jsonParameter(payload)]
          );
        }
      }
      const facility = facilityFromTypedRecords(records);
      const { groups } = buildFacilityGroups(facility);
      for (const group of groups) await upsertFacilityGroup(connection, group);
    });
    await pool.query(`DROP TABLE ${LEGACY_FACILITY_INFORMATION_TABLE}`);
  }

  if (await tableExists('parking_logs')) {
    await pool.query(
      `INSERT IGNORE INTO system_logs (log_id, payload)
       SELECT log_id, payload FROM parking_logs`
    );
  }
  if (await tableExists('parking_levels') ||
      await tableExists('parking_zones') ||
      await tableExists('parking_slots')) {
    let levels = [];
    let zones = [];
    let slots = [];
    if (await tableExists('parking_levels')) {
      [levels] = await pool.query('SELECT level_number FROM parking_levels');
    }
    if (await tableExists('parking_zones')) {
      [zones] = await pool.query('SELECT slot_level, zone_code, zone_name FROM parking_zones');
    }
    if (await tableExists('parking_slots')) {
      [slots] = await pool.query(
        'SELECT slot_id, slot_name, slot_type, slot_level, zone_code FROM parking_slots'
      );
    }
    const legacyRecords = [
      ...levels.map(row => ({ record_type: 'level', payload: { level: Number(row.level_number) } })),
      ...zones.map(row => ({
        record_type: 'zone',
        payload: { level: Number(row.slot_level), code: row.zone_code, name: row.zone_name }
      })),
      ...slots.map(row => ({
        record_type: 'slot',
        record_key: row.slot_id,
        payload: {
          id: row.slot_id,
          name: row.slot_name,
          type: row.slot_type,
          level: Number(row.slot_level),
          zoneCode: row.zone_code
        }
      }))
    ];
    const { groups } = buildFacilityGroups(facilityFromTypedRecords(legacyRecords));
    await transaction(async connection => {
      for (const group of groups) await upsertFacilityGroup(connection, group);
    });
  }
}

async function createSchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS system_logs (
      log_id BIGINT NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parking_system_settings (
      settings_id TINYINT NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parking_locks (
      lock_name VARCHAR(32) NOT NULL PRIMARY KEY
    )`,
    `CREATE TABLE IF NOT EXISTS parking_migrations (
      migration_key VARCHAR(64) NOT NULL PRIMARY KEY,
      completed_at DATETIME(3) NULL
    )`
  ];
  for (const statement of statements) await pool.query(statement);
  await migrateExistingFacilityInformation();
  await pool.query(
    "INSERT IGNORE INTO parking_locks (lock_name) VALUES ('reservations'), ('logs'), ('accounts')"
  );
  for (const migrationKey of [
    MIGRATION_KEY,
    NORMALIZED_MIGRATION_KEY,
    PROFILE_NOTES_MIGRATION_KEY,
    PARKING_TABLE_MIGRATION_KEY,
    FACILITY_LAYOUT_MIGRATION_KEY
  ]) {
    await pool.execute(
      'INSERT IGNORE INTO parking_migrations (migration_key, completed_at) VALUES (?, NULL)',
      [migrationKey]
    );
  }
  await markMigrationComplete(pool, FACILITY_LAYOUT_MIGRATION_KEY);
  if (!await getMigrationCompletedAt(pool, MIGRATION_KEY)) await createLegacySchema();
}

async function createLegacySchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS parking_tickets (
      ticket_id VARCHAR(32) NOT NULL PRIMARY KEY,
      owner_email VARCHAR(254) NOT NULL,
      plate VARCHAR(64) NOT NULL,
      status VARCHAR(32) NOT NULL,
      assigned_slot VARCHAR(24) NULL,
      reservation_expires_at DATETIME(3) NULL,
      payload JSON NOT NULL,
      INDEX idx_parking_tickets_owner_status (owner_email, status),
      INDEX idx_parking_tickets_plate_status (plate, status),
      INDEX idx_parking_tickets_slot_status (assigned_slot, status)
    )`,
    `CREATE TABLE IF NOT EXISTS parking_sensors (
      sensor_id VARCHAR(24) NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parking_facility (
      facility_id TINYINT NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parking_profiles (
      email VARCHAR(254) NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parking_accounts (
      email VARCHAR(254) NOT NULL PRIMARY KEY,
      payload JSON NOT NULL
    )`
  ];
  for (const statement of statements) await pool.query(statement);
}

async function dropLegacySchema() {
  await pool.query(
    'DROP TABLE IF EXISTS parking_accounts, parking_facility, parking_profiles, parking_sensors, parking_tickets, parking_bay_claims, parkings'
  );
  if (await tableExists('sensors')) {
    const [constraints] = await pool.execute(
      `SELECT DISTINCT constraint_name FROM information_schema.key_column_usage
       WHERE table_schema = DATABASE() AND table_name = 'sensors'
         AND referenced_table_name = 'parking_slots'`
    );
    for (const row of constraints) {
      const constraintName = String(row.constraint_name).replace(/`/g, '``');
      await pool.query(`ALTER TABLE sensors DROP FOREIGN KEY \`${constraintName}\``);
    }
  }
  for (const tableName of ['parking_slots', 'parking_zones', 'parking_levels']) {
    if (await tableExists(tableName)) await pool.query(`DROP TABLE ${tableName}`);
  }
  await pool.query('DROP TABLE IF EXISTS parking_logs');
}

async function createNormalizedSchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      user_id CHAR(36) NOT NULL PRIMARY KEY,
      user_name VARCHAR(80) NOT NULL,
      user_phone_no VARCHAR(32) NULL,
      user_email VARCHAR(254) NOT NULL UNIQUE,
      user_password_hash VARCHAR(128) NULL,
      user_password_salt VARCHAR(64) NULL,
      user_nid VARCHAR(32) NULL,
      user_license_number VARCHAR(32) NULL,
      user_notes TEXT NULL,
      user_approval_status VARCHAR(16) NOT NULL DEFAULT 'APPROVED'
    )`,
    `CREATE TABLE IF NOT EXISTS admins (
      admin_id VARCHAR(64) NOT NULL PRIMARY KEY,
      admin_name VARCHAR(80) NOT NULL,
      admin_email VARCHAR(254) NOT NULL UNIQUE,
      admin_password_hash VARCHAR(128) NULL,
      admin_password_salt VARCHAR(64) NULL,
      department VARCHAR(120) NULL,
      facility_name VARCHAR(120) NULL,
      facility_location VARCHAR(255) NULL,
      contact_number VARCHAR(32) NULL
    )`,
    `CREATE TABLE IF NOT EXISTS vehicles (
      vehicle_id CHAR(36) NOT NULL PRIMARY KEY,
      user_id CHAR(36) NOT NULL,
      vehicle_name VARCHAR(80) NULL,
      vehicle_manufacturer VARCHAR(80) NULL,
      ev_early_booking_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      vehicle_type VARCHAR(48) NOT NULL,
      vehicle_license_number VARCHAR(64) NOT NULL,
      is_primary BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE KEY uq_vehicles_user_license (user_id, vehicle_license_number),
      CONSTRAINT fk_vehicles_user FOREIGN KEY (user_id) REFERENCES users (user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS bookings (
      booking_id VARCHAR(32) NOT NULL PRIMARY KEY,
      booking_user_id CHAR(36) NOT NULL,
      booking_vehicle_id CHAR(36) NULL,
      booking_name VARCHAR(80) NOT NULL,
      booking_date DATETIME(3) NULL,
      booking_type VARCHAR(32) NOT NULL,
      booking_status VARCHAR(32) NOT NULL,
      booking_plate VARCHAR(64) NOT NULL,
      booking_vehicle_type VARCHAR(48) NOT NULL,
      INDEX idx_bookings_user_status (booking_user_id, booking_status),
      INDEX idx_bookings_plate_status (booking_plate, booking_status),
      CONSTRAINT fk_bookings_user FOREIGN KEY (booking_user_id) REFERENCES users (user_id),
      CONSTRAINT fk_bookings_vehicle FOREIGN KEY (booking_vehicle_id) REFERENCES vehicles (vehicle_id)
        ON DELETE SET NULL
    )`,
    `CREATE TABLE IF NOT EXISTS parking (
      parking_id VARCHAR(32) NOT NULL PRIMARY KEY,
      booking_id VARCHAR(32) NOT NULL UNIQUE,
      user_id CHAR(36) NOT NULL,
      parking_name VARCHAR(80) NOT NULL,
      slot_id VARCHAR(24) NULL,
      parking_date DATETIME(3) NULL,
      parking_time DATETIME(3) NULL,
      parking_end_time DATETIME(3) NULL,
      parking_status VARCHAR(32) NOT NULL,
      reservation_expires_at DATETIME(3) NULL,
      entry_time DATETIME(3) NULL,
      parked_at DATETIME(3) NULL,
      grace_expiry_time DATETIME(3) NULL,
      billing_start_time DATETIME(3) NULL,
      exit_time DATETIME(3) NULL,
      total_duration_sec BIGINT NULL,
      total_fare DECIMAL(12, 2) NULL,
      is_early_booking BOOLEAN NOT NULL DEFAULT FALSE,
      early_booking_minutes SMALLINT NULL,
      early_booking_status VARCHAR(16) NOT NULL DEFAULT 'NONE',
      CONSTRAINT fk_parking_booking FOREIGN KEY (booking_id) REFERENCES bookings (booking_id),
      CONSTRAINT fk_parking_user FOREIGN KEY (user_id) REFERENCES users (user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS payments (
      payment_id VARCHAR(40) NOT NULL PRIMARY KEY,
      booking_id VARCHAR(32) NOT NULL UNIQUE,
      user_id CHAR(36) NOT NULL,
      payment_type VARCHAR(16) NOT NULL,
      payment_method VARCHAR(16) NULL,
      payment_provider VARCHAR(24) NULL,
      payment_status VARCHAR(24) NOT NULL,
      payment_date DATETIME(3) NULL,
      amount DECIMAL(12, 2) NULL,
      transaction_id VARCHAR(64) NULL,
      CONSTRAINT fk_payments_booking FOREIGN KEY (booking_id) REFERENCES bookings (booking_id),
      CONSTRAINT fk_payments_user FOREIGN KEY (user_id) REFERENCES users (user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS ev_booking_lives (
      user_id CHAR(36) NOT NULL PRIMARY KEY,
      month_key CHAR(7) NOT NULL,
      lives_remaining TINYINT UNSIGNED NOT NULL DEFAULT 3,
      cooldown_until DATETIME(3) NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3),
      CONSTRAINT fk_ev_booking_lives_user FOREIGN KEY (user_id) REFERENCES users (user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS ev_booking_life_purchases (
      purchase_id VARCHAR(64) NOT NULL PRIMARY KEY,
      user_id CHAR(36) NOT NULL,
      month_key CHAR(7) NOT NULL,
      lives_added TINYINT UNSIGNED NOT NULL,
      amount DECIMAL(12, 2) NOT NULL,
      payment_method VARCHAR(16) NOT NULL,
      payment_provider VARCHAR(24) NOT NULL,
      payment_status VARCHAR(24) NOT NULL,
      payment_date DATETIME(3) NOT NULL,
      transaction_id VARCHAR(64) NOT NULL UNIQUE,
      INDEX idx_ev_life_purchases_user_month (user_id, month_key),
      CONSTRAINT fk_ev_life_purchases_user FOREIGN KEY (user_id) REFERENCES users (user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS sensors (
      sensor_id VARCHAR(24) NOT NULL PRIMARY KEY,
      sensor_type VARCHAR(40) NOT NULL,
      sensor_name VARCHAR(40) NOT NULL,
      slot_id VARCHAR(24) NOT NULL,
      status VARCHAR(24) NOT NULL,
      admin_closed BOOLEAN NOT NULL DEFAULT FALSE
    )`
  ];
  for (const statement of statements) await pool.query(statement);
  const [userNotesColumn] = await pool.execute(
    `SELECT COUNT(*) AS column_count FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'user_notes'`
  );
  if (Number(userNotesColumn[0].column_count) === 0) {
    await pool.query('ALTER TABLE users ADD COLUMN user_notes TEXT NULL');
  }
  const [userApprovalStatusColumn] = await pool.execute(
    `SELECT COUNT(*) AS column_count FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'users'
       AND column_name = 'user_approval_status'`
  );
  if (Number(userApprovalStatusColumn[0].column_count) === 0) {
    await pool.query(
      "ALTER TABLE users ADD COLUMN user_approval_status VARCHAR(16) NOT NULL DEFAULT 'APPROVED'"
    );
  }
  const [vehicleManufacturerColumn] = await pool.execute(
    `SELECT COUNT(*) AS column_count FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'vehicles' AND column_name = 'vehicle_manufacturer'`
  );
  if (Number(vehicleManufacturerColumn[0].column_count) === 0) {
    await pool.query('ALTER TABLE vehicles ADD COLUMN vehicle_manufacturer VARCHAR(80) NULL');
  }
  const [earlyBookingEnabledColumn] = await pool.execute(
    `SELECT COUNT(*) AS column_count FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'vehicles'
       AND column_name = 'ev_early_booking_enabled'`
  );
  if (Number(earlyBookingEnabledColumn[0].column_count) === 0) {
    await pool.query(
      'ALTER TABLE vehicles ADD COLUMN ev_early_booking_enabled BOOLEAN NOT NULL DEFAULT FALSE'
    );
  }
  for (const [columnName, definition] of [
    ['is_early_booking', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['early_booking_minutes', 'SMALLINT NULL'],
    ['early_booking_status', "VARCHAR(16) NOT NULL DEFAULT 'NONE'"]
  ]) {
    const [column] = await pool.execute(
      `SELECT COUNT(*) AS column_count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'parking' AND column_name = ?`,
      [columnName]
    );
    if (Number(column[0].column_count) === 0) {
      await pool.query(`ALTER TABLE parking ADD COLUMN ${columnName} ${definition}`);
    }
  }
  const [cooldownColumn] = await pool.execute(
    `SELECT COUNT(*) AS column_count FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'ev_booking_lives'
       AND column_name = 'cooldown_until'`
  );
  if (Number(cooldownColumn[0].column_count) === 0) {
    await pool.query('ALTER TABLE ev_booking_lives ADD COLUMN cooldown_until DATETIME(3) NULL');
  }
  for (const migrationKey of [
    NORMALIZED_MIGRATION_KEY,
    PROFILE_NOTES_MIGRATION_KEY,
    PARKING_TABLE_MIGRATION_KEY
  ]) {
    await pool.execute(
      'INSERT IGNORE INTO parking_migrations (migration_key, completed_at) VALUES (?, NULL)',
      [migrationKey]
    );
  }
}

function legacyRows(tableRows) {
  return tableRows.map(row => parseJson(row.payload));
}

function normalizedAccountName(email) {
  return String(email || '').split('@')[0] || 'Parking User';
}

async function insertNormalizedUser(connection, profile, account, approvalStatus = 'APPROVED') {
  const email = String(profile.email || account.email || '').trim().toLowerCase();
  if (!email) return null;
  const userId = crypto.randomUUID();
  await connection.execute(
    `INSERT INTO users
      (user_id, user_name, user_phone_no, user_email, user_password_hash, user_password_salt,
       user_nid, user_license_number, user_notes, user_approval_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      String(profile.fullName || account.name || normalizedAccountName(email)).slice(0, 80),
      profile.phone || null,
      email,
      account.passwordHash || null,
      account.passwordSalt || null,
      profile.nidNumber || null,
      profile.driverLicenseNumber || null,
      profile.notes || null,
      approvalStatus
    ]
  );
  return userId;
}

async function insertNormalizedAdmin(connection, profile, account) {
  const email = String(profile.email || account.email || '').trim().toLowerCase();
  if (!email) return null;
  const adminId = String(profile.adminId || `ADMIN-${crypto.randomUUID()}`).slice(0, 64);
  await connection.execute(
    `INSERT INTO admins
      (admin_id, admin_name, admin_email, admin_password_hash, admin_password_salt,
       department, facility_name, facility_location, contact_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      adminId,
      String(profile.fullName || account.name || normalizedAccountName(email)).slice(0, 80),
      email,
      account.passwordHash || null,
      account.passwordSalt || null,
      profile.department || null,
      profile.facilityName || null,
      profile.location || null,
      profile.phone || null
    ]
  );
  return adminId;
}

async function getOrCreateVehicle(
  connection,
  userId,
  licenseNumber,
  vehicleType,
  vehicleName = null,
  isPrimary = false,
  vehicleManufacturer = null,
  earlyBookingEnabled
) {
  const license = String(licenseNumber || '').trim().toUpperCase();
  const manufacturer = String(vehicleManufacturer || '').trim() || null;
  const earlyBookingSetting = typeof earlyBookingEnabled === 'boolean' ? earlyBookingEnabled : null;
  if (!license) return null;
  const [existing] = await connection.execute(
    'SELECT vehicle_id FROM vehicles WHERE user_id = ? AND vehicle_license_number = ?',
    [userId, license]
  );
  if (existing[0]) {
    if (vehicleName || manufacturer || isPrimary || earlyBookingSetting !== null) {
      await connection.execute(
        `UPDATE vehicles SET vehicle_name = COALESCE(?, vehicle_name),
           vehicle_manufacturer = CASE WHEN ? THEN ? ELSE COALESCE(?, vehicle_manufacturer) END,
           ev_early_booking_enabled = COALESCE(?, ev_early_booking_enabled), vehicle_type = ?,
           is_primary = CASE WHEN ? THEN TRUE ELSE is_primary END WHERE vehicle_id = ?`,
        [vehicleName, isPrimary, manufacturer, manufacturer,
          earlyBookingSetting, vehicleType || 'Sedan', isPrimary, existing[0].vehicle_id]
      );
    }
    return existing[0].vehicle_id;
  }
  const vehicleId = crypto.randomUUID();
  await connection.execute(
    `INSERT INTO vehicles
      (vehicle_id, user_id, vehicle_name, vehicle_manufacturer, ev_early_booking_enabled,
       vehicle_type, vehicle_license_number, is_primary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [vehicleId, userId, vehicleName, manufacturer, earlyBookingSetting === true,
      vehicleType || 'Sedan', license, isPrimary]
  );
  return vehicleId;
}

async function ensureNormalizedUser(connection, userIds, email, name = '') {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (userIds.has(normalizedEmail)) return userIds.get(normalizedEmail);
  if (!normalizedEmail) throw new Error('A booking is missing its owner email.');
  const userId = crypto.randomUUID();
  await connection.execute(
    `INSERT INTO users
      (user_id, user_name, user_phone_no, user_email, user_password_hash, user_password_salt,
       user_nid, user_license_number, user_notes)
     VALUES (?, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL)`,
    [userId, String(name || normalizedAccountName(normalizedEmail)).slice(0, 80), normalizedEmail]
  );
  userIds.set(normalizedEmail, userId);
  return userId;
}

async function importFacility(connection, facility) {
  const { groups } = buildFacilityGroups(facility);
  for (const group of groups) await upsertFacilityGroup(connection, group);
}

async function facilitySlotExists(connection, slotId) {
  const [rows] = await connection.execute(
    `SELECT bays FROM ${FACILITY_INFORMATION_TABLE}`
  );
  return rows.some(row => parseJson(row.bays).some(bay => bay.id === slotId));
}

async function importTicket(connection, ticket, userIds, profileByEmail) {
  const email = String(ticket.ownerEmail || '').trim().toLowerCase();
  const profile = profileByEmail.get(email) || {};
  const userId = await ensureNormalizedUser(connection, userIds, email, ticket.driverName || profile.fullName);
  const vehicleType = String(ticket.vehicleType || profile.vehicleType || 'Sedan');
  const plate = String(ticket.plate || profile.plate || '').trim().toUpperCase();
  const vehicleId = await getOrCreateVehicle(connection, userId, plate, vehicleType);
  const bookingName = String(ticket.driverName || profile.fullName || normalizedAccountName(email)).slice(0, 80);
  const bookingType = String(ticket.bookingType || (/^EV\b/i.test(vehicleType) ? 'EV_CHARGING' : 'RESERVE')).toUpperCase();
  await connection.execute(
    `INSERT INTO bookings
      (booking_id, booking_user_id, booking_vehicle_id, booking_name, booking_date,
       booking_type, booking_status, booking_plate, booking_vehicle_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE booking_user_id = VALUES(booking_user_id),
       booking_vehicle_id = VALUES(booking_vehicle_id), booking_name = VALUES(booking_name),
       booking_date = VALUES(booking_date), booking_type = VALUES(booking_type),
       booking_status = VALUES(booking_status), booking_plate = VALUES(booking_plate),
       booking_vehicle_type = VALUES(booking_vehicle_type)`,
    [
      ticket.ticketId,
      userId,
      vehicleId,
      bookingName,
      sqlDate(ticket.createdAt),
      bookingType,
      String(ticket.status || 'READY'),
      plate,
      vehicleType
    ]
  );

  await connection.execute(
    `INSERT INTO parking
      (parking_id, booking_id, user_id, parking_name, slot_id, parking_date,
       parking_time, parking_end_time, parking_status, reservation_expires_at,
       entry_time, parked_at, grace_expiry_time, billing_start_time, exit_time,
       total_duration_sec, total_fare)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), parking_name = VALUES(parking_name),
       slot_id = VALUES(slot_id), parking_date = VALUES(parking_date),
       parking_time = VALUES(parking_time), parking_end_time = VALUES(parking_end_time),
       parking_status = VALUES(parking_status), reservation_expires_at = VALUES(reservation_expires_at),
       entry_time = VALUES(entry_time), parked_at = VALUES(parked_at),
       grace_expiry_time = VALUES(grace_expiry_time), billing_start_time = VALUES(billing_start_time),
       exit_time = VALUES(exit_time), total_duration_sec = VALUES(total_duration_sec),
       total_fare = VALUES(total_fare)`,
    [
      ticket.ticketId,
      ticket.ticketId,
      userId,
      bookingName,
      ticket.assignedSlot || null,
      sqlDate(ticket.entryTime || ticket.createdAt),
      sqlDate(ticket.parkedAt || ticket.entryTime),
      sqlDate(ticket.exitTime),
      String(ticket.status || 'READY'),
      sqlDate(ticket.reservationExpiresAt),
      sqlDate(ticket.entryTime),
      sqlDate(ticket.parkedAt),
      sqlDate(ticket.graceExpiryTime),
      sqlDate(ticket.billingStartTime),
      sqlDate(ticket.exitTime),
      Number.isFinite(Number(ticket.totalDurationSec)) ? Number(ticket.totalDurationSec) : null,
      Number.isFinite(Number(ticket.totalFare)) ? Number(ticket.totalFare) : null
    ]
  );

  if (ticket.paymentStatus || ticket.paymentMethod || ticket.transactionId) {
    const provider = String(ticket.paymentProvider || '').toUpperCase();
    const paymentType = ticket.paymentMethod === 'CASH'
      ? 'CASH'
      : ticket.paymentMethod === 'ONLINE'
        ? (['VISA', 'MASTERCARD', 'AMEX'].includes(provider) ? 'CARD' : 'MFS')
        : 'PENDING';
    await connection.execute(
      `INSERT INTO payments
        (payment_id, booking_id, user_id, payment_type, payment_method, payment_provider,
         payment_status, payment_date, amount, transaction_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), payment_type = VALUES(payment_type),
         payment_method = VALUES(payment_method), payment_provider = VALUES(payment_provider),
         payment_status = VALUES(payment_status), payment_date = VALUES(payment_date),
         amount = VALUES(amount), transaction_id = VALUES(transaction_id)`,
      [
        `PAY-${ticket.ticketId}`,
        ticket.ticketId,
        userId,
        paymentType,
        ticket.paymentMethod || null,
        ticket.paymentProvider || null,
        ticket.paymentStatus || 'PENDING',
        sqlDate(ticket.paidAt || ticket.exitTime),
        Number.isFinite(Number(ticket.totalFare)) ? Number(ticket.totalFare) : null,
        ticket.transactionId || null
      ]
    );
  }
}

async function migrateLegacyToNormalized() {
  await transaction(async connection => {
    if (await getMigrationCompletedAt(connection, NORMALIZED_MIGRATION_KEY, true)) return;

    const [counts] = await connection.query(
      `SELECT
        (SELECT COUNT(*) FROM users) +
        (SELECT COUNT(*) FROM admins) +
        (SELECT COUNT(*) FROM vehicles) +
        (SELECT COUNT(*) FROM bookings) +
        (SELECT COUNT(*) FROM parking) +
        (SELECT COUNT(*) FROM payments) +
        (SELECT COUNT(*) FROM ${FACILITY_INFORMATION_TABLE}) +
        (SELECT COUNT(*) FROM sensors) AS row_count`
    );
    if (Number(counts[0].row_count) !== 0) {
      throw new Error(
        'Normalized TiDB tables already contain data but the migration is incomplete. No records were changed.'
      );
    }

    const [ticketRows] = await connection.query('SELECT payload FROM parking_tickets ORDER BY ticket_id');
    const [sensorRows] = await connection.query('SELECT payload FROM parking_sensors ORDER BY sensor_id');
    const [facilityRows] = await connection.query('SELECT payload FROM parking_facility WHERE facility_id = 1');
    const [profileRows] = await connection.query('SELECT email, payload FROM parking_profiles');
    const [accountRows] = await connection.query('SELECT email, payload FROM parking_accounts');
    const tickets = legacyRows(ticketRows);
    const sensorsToImport = legacyRows(sensorRows);
    const facility = facilityRows[0] ? parseJson(facilityRows[0].payload) : { decks: [] };
    const profiles = new Map(profileRows.map(row => [row.email, parseJson(row.payload)]));
    const accounts = new Map(accountRows.map(row => [row.email, parseJson(row.payload)]));
    const userIds = new Map();

    const emails = new Set([...profiles.keys(), ...accounts.keys()]);
    for (const ticket of tickets) {
      if (ticket.ownerEmail) emails.add(String(ticket.ownerEmail).toLowerCase());
    }
    for (const email of emails) {
      const profile = profiles.get(email) || { email };
      const account = accounts.get(email) || { email };
      const role = String(account.role || profile.role || 'USER').toUpperCase();
      if (role === 'ADMIN') {
        await insertNormalizedAdmin(connection, profile, account);
      } else {
        const userId = await insertNormalizedUser(connection, profile, account);
        userIds.set(email, userId);
        const vehicleId = await getOrCreateVehicle(
          connection,
          userId,
          profile.plate,
          profile.vehicleType || 'Sedan',
          profile.vehicleName || null,
          true,
          profile.manufacturer || null,
          profile.evEarlyBookingEnabled === true
        );
      }
    }

    await importFacility(connection, facility);
    for (const ticket of tickets) {
      await importTicket(connection, ticket, userIds, profiles);
    }
    for (const sensor of sensorsToImport) {
      if (!await facilitySlotExists(connection, sensor.id)) {
        throw new Error(`Sensor ${sensor.id} is not associated with a configured parking slot.`);
      }
      await connection.execute(
        `INSERT INTO sensors
          (sensor_id, sensor_type, sensor_name, slot_id, status, admin_closed)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE sensor_type = VALUES(sensor_type), sensor_name = VALUES(sensor_name),
           slot_id = VALUES(slot_id), status = VALUES(status), admin_closed = VALUES(admin_closed)`,
        [sensor.id, sensor.type || 'ULTRASONIC', sensor.name || sensor.id, sensor.id,
          sensor.status || 'FUNCTIONING', sensor.adminClosed === true]
      );
    }

    await markMigrationComplete(connection, NORMALIZED_MIGRATION_KEY);
  });
}

async function migrateLegacyProfileNotes() {
  await transaction(async connection => {
    if (await getMigrationCompletedAt(connection, PROFILE_NOTES_MIGRATION_KEY, true)) return;

    const [profiles] = await connection.query('SELECT email, payload FROM parking_profiles');
    for (const row of profiles) {
      const profile = parseJson(row.payload);
      if (profile.notes === undefined || profile.notes === null) continue;
      await connection.execute(
        'UPDATE users SET user_notes = ? WHERE user_email = ? AND user_notes IS NULL',
        [String(profile.notes), row.email]
      );
    }
    await markMigrationComplete(connection, PROFILE_NOTES_MIGRATION_KEY);
  });
}

async function tableExists(tableName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS table_count FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [tableName]
  );
  return Number(rows[0].table_count) > 0;
}

async function columnExists(tableName, columnName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS column_count FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [tableName, columnName]
  );
  return Number(rows[0].column_count) > 0;
}

async function indexExists(tableName, indexName) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS index_count FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
    [tableName, indexName]
  );
  return Number(rows[0].index_count) > 0;
}

async function migrateToSingleParkingTable() {
  if (await getMigrationCompletedAt(pool, PARKING_TABLE_MIGRATION_KEY)) return;

  if (await tableExists('parkings')) {
    const optionalBookingFields = [
      'booking_slot_id', 'reservation_expires_at', 'entry_time', 'parked_at',
      'grace_expiry_time', 'billing_start_time', 'exit_time', 'total_duration_sec',
      'total_fare'
    ];
    const bookingFieldPresent = {};
    for (const field of optionalBookingFields) {
      bookingFieldPresent[field] = await columnExists('bookings', field);
    }
    const selectBookingField = (field, fallback = 'NULL') =>
      bookingFieldPresent[field] ? `b.${field}` : fallback;
    const existingClaims = await tableExists('parking_bay_claims');
    await transaction(async connection => {
      await connection.query(
        `INSERT INTO parking
          (parking_id, booking_id, user_id, parking_name, slot_id, parking_date,
           parking_time, parking_end_time, parking_status, reservation_expires_at,
           entry_time, parked_at, grace_expiry_time, billing_start_time, exit_time,
           total_duration_sec, total_fare)
         SELECT p.parking_id, p.booking_id, p.user_id, p.parking_name,
           COALESCE(p.slot_id, ${selectBookingField('booking_slot_id')}),
           p.parking_date, p.parking_time, p.parking_end_time, p.parking_status,
           ${selectBookingField('reservation_expires_at')},
           COALESCE(${selectBookingField('entry_time')}, p.parking_date),
           COALESCE(${selectBookingField('parked_at')}, p.parking_time),
           ${selectBookingField('grace_expiry_time')},
           ${selectBookingField('billing_start_time')},
           COALESCE(${selectBookingField('exit_time')}, p.parking_end_time),
           ${selectBookingField('total_duration_sec')},
           ${selectBookingField('total_fare')}
         FROM parkings p
         LEFT JOIN bookings b ON b.booking_id = p.booking_id
         ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), parking_name = VALUES(parking_name),
           slot_id = VALUES(slot_id), parking_date = VALUES(parking_date),
           parking_time = VALUES(parking_time), parking_end_time = VALUES(parking_end_time),
           parking_status = VALUES(parking_status),
           reservation_expires_at = VALUES(reservation_expires_at),
           entry_time = VALUES(entry_time), parked_at = VALUES(parked_at),
           grace_expiry_time = VALUES(grace_expiry_time), billing_start_time = VALUES(billing_start_time),
           exit_time = VALUES(exit_time), total_duration_sec = VALUES(total_duration_sec),
           total_fare = VALUES(total_fare)`
      );
      if (existingClaims) {
        await connection.query(
          `UPDATE parking p
           JOIN parking_bay_claims c ON c.ticket_id = p.booking_id
           SET p.slot_id = c.slot_id, p.reservation_expires_at = c.expires_at`
        );
      }
    });

    if (await indexExists('bookings', 'idx_bookings_slot_status')) {
      await pool.query('ALTER TABLE bookings DROP INDEX idx_bookings_slot_status');
    }
    const bookingColumnsToRemove = [
      'booking_slot_id', 'reservation_expires_at', 'entry_time', 'parked_at',
      'grace_expiry_time', 'billing_start_time', 'exit_time', 'total_duration_sec',
      'total_fare', 'payment_status', 'transaction_id'
    ];
    for (const column of bookingColumnsToRemove) {
      if (await columnExists('bookings', column)) {
        await pool.query(`ALTER TABLE bookings DROP COLUMN ${column}`);
      }
    }
  }

  await markMigrationComplete(pool, PARKING_TABLE_MIGRATION_KEY);
}

function readLegacyFile(directory, name, fallback) {
  const filePath = path.join(directory, name);
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readLegacyUserBackupSnapshot(dataDirectory) {
  const snapshots = [];
  for (const name of ['accounts.json', 'profiles.json', 'tickets.json']) {
    const filePath = path.join(dataDirectory, name);
    if (!fs.existsSync(filePath)) continue;
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const isRecordMap = name !== 'tickets.json'
      && value && !Array.isArray(value) && typeof value === 'object';
    if (name === 'tickets.json' ? !Array.isArray(value) : !isRecordMap) {
      throw new Error(`Cannot safely purge user data: ${name} has an unexpected JSON shape.`);
    }
    snapshots.push({ name, filePath, value });
  }
  return snapshots;
}

function writeLegacyJsonAtomically(filePath, value) {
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

function purgeLegacyUserBackups(snapshots, email, ticketIds) {
  const ticketIdSet = new Set(ticketIds);
  const removed = {};
  for (const snapshot of snapshots) {
    if (snapshot.name === 'tickets.json') {
      const retained = snapshot.value.filter(ticket => {
        const ticketEmail = String(ticket?.ownerEmail || ticket?.email || '').trim().toLowerCase();
        const ticketId = String(ticket?.ticketId || ticket?.id || '');
        return ticketEmail !== email && !ticketIdSet.has(ticketId);
      });
      removed.tickets = snapshot.value.length - retained.length;
      if (removed.tickets) writeLegacyJsonAtomically(snapshot.filePath, retained);
      continue;
    }

    let removedCount = 0;
    for (const [key, record] of Object.entries(snapshot.value)) {
      const recordEmail = String(record?.email || '').trim().toLowerCase();
      if (key.trim().toLowerCase() === email || recordEmail === email) {
        delete snapshot.value[key];
        removedCount += 1;
      }
    }
    removed[snapshot.name === 'accounts.json' ? 'accounts' : 'profiles'] = removedCount;
    if (removedCount) writeLegacyJsonAtomically(snapshot.filePath, snapshot.value);
  }
  return removed;
}

async function importLegacyJson(dataDirectory) {
  await transaction(async connection => {
    if (await getMigrationCompletedAt(connection, MIGRATION_KEY, true)) return;

    const [counts] = await connection.query(
      `SELECT
        (SELECT COUNT(*) FROM parking_tickets) +
        (SELECT COUNT(*) FROM parking_sensors) +
        (SELECT COUNT(*) FROM parking_facility) +
        (SELECT COUNT(*) FROM system_logs) +
        (SELECT COUNT(*) FROM parking_profiles) +
        (SELECT COUNT(*) FROM parking_accounts) +
        (SELECT COUNT(*) FROM parking_system_settings) AS row_count`
    );
    if (Number(counts[0].row_count) !== 0) {
      throw new Error(
        'TiDB parking tables already contain data, but the JSON import is not marked complete. No local records were imported.'
      );
    }

    const tickets = readLegacyFile(dataDirectory, 'tickets.json', []);
    const sensors = readLegacyFile(dataDirectory, 'sensors.json', []);
    const facility = readLegacyFile(dataDirectory, 'facility.json', null);
    const logs = readLegacyFile(dataDirectory, 'logs.json', []);
    const profiles = readLegacyFile(dataDirectory, 'profiles.json', {});
    const accounts = readLegacyFile(dataDirectory, 'accounts.json', {});
    const settings = readLegacyFile(dataDirectory, 'system-settings.json', { demoAccountsEnabled: false });

    if (!Array.isArray(tickets) || !Array.isArray(sensors) || !Array.isArray(logs)) {
      throw new Error('Legacy ticket, sensor, and log files must contain JSON arrays.');
    }
    if (!profiles || Array.isArray(profiles) || typeof profiles !== 'object') {
      throw new Error('Legacy profiles file must contain a JSON object.');
    }
    if (!accounts || Array.isArray(accounts) || typeof accounts !== 'object') {
      throw new Error('Legacy accounts file must contain a JSON object.');
    }

    for (const ticket of tickets) await upsertTicket(connection, ticket);
    await upsertJsonRows(connection, 'parking_sensors', 'sensor_id', 'payload',
      sensors.map(sensor => [sensor.id, sensor]));
    if (facility) {
      await connection.execute(
        'INSERT INTO parking_facility (facility_id, payload) VALUES (1, ?)',
        [jsonParameter(facility)]
      );
    }
    for (const log of logs) {
      await connection.execute(
        'INSERT INTO system_logs (log_id, payload) VALUES (?, ?)',
        [log.id, jsonParameter(log)]
      );
    }
    await upsertJsonRows(connection, 'parking_profiles', 'email', 'payload',
      Object.entries(profiles));
    await upsertJsonRows(connection, 'parking_accounts', 'email', 'payload',
      Object.entries(accounts));
    await connection.execute(
      'INSERT INTO parking_system_settings (settings_id, payload) VALUES (1, ?)',
      [jsonParameter(settings)]
    );

    const claimedSlots = new Set();
    for (const ticket of tickets) {
      if (!ticket.assignedSlot || !['BOOKED', 'PARKED'].includes(ticket.status)) continue;
      const expiry = sqlDate(ticket.reservationExpiresAt);
      if (expiry && expiry.getTime() <= Date.now()) continue;
      if (claimedSlots.has(ticket.assignedSlot)) {
        throw new Error(
          'Legacy data has multiple active tickets assigned to the same bay. Resolve the slot conflict before importing.'
        );
      }
      claimedSlots.add(ticket.assignedSlot);
    }

    await markMigrationComplete(connection, MIGRATION_KEY);
  });
}

async function initializeDatabase(options = {}) {
  const required = ['DB_HOST', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE'];
  const configured = required.filter(name => Boolean(process.env[name]));
  if (process.env.USE_LOCAL_DB === 'true' || configured.length === 0) {
    useLocalDatabase = true;
    await localDatabase.initializeDatabase(options);
    return;
  }
  useLocalDatabase = false;
  const missing = required.filter(name => !process.env[name]);
  if (missing.length) {
    throw new Error(`Missing database configuration: ${missing.join(', ')}.`);
  }
  const port = Number(process.env.DB_PORT || 4000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be a valid TCP port.');
  }

  pool = mysql.createPool({
    host: process.env.DB_HOST,
    port,
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE,
    ssl: { rejectUnauthorized: true },
    waitForConnections: true,
    connectionLimit: 10,
    timezone: 'Z'
  });

  await pool.query('SELECT 1');
  await createSchema();
  await importLegacyJson(options.dataDirectory || __dirname);
  await createNormalizedSchema();
  await migrateLegacyToNormalized();
  await migrateLegacyFacilityBayTypes();
  await migrateLegacyProfileNotes();
  await migrateToSingleParkingTable();
  await dropLegacySchema();
}

async function readTickets() {
  await transaction(async connection => {
    const [expiredRows] = await connection.query(
      `SELECT ticket_id, payload FROM parking_tickets
       WHERE status = 'BOOKED' AND reservation_expires_at IS NOT NULL
         AND reservation_expires_at <= UTC_TIMESTAMP(3)
       FOR UPDATE`
    );
    for (const row of expiredRows) {
      const ticket = parseJson(row.payload);
      delete ticket.assignedSlot;
      delete ticket.reservationExpiresAt;
      await upsertTicket(connection, ticket);
      await connection.execute('DELETE FROM parking_bay_claims WHERE ticket_id = ?', [row.ticket_id]);
    }
    await connection.query(
      'DELETE FROM parking_bay_claims WHERE expires_at IS NOT NULL AND expires_at <= UTC_TIMESTAMP(3)'
    );
  });

  const [rows] = await pool.query('SELECT payload FROM parking_tickets ORDER BY ticket_id');
  return new Map(rows.map(row => {
    const ticket = parseJson(row.payload);
    return [ticket.ticketId, ticket];
  }));
}

async function saveTicket(ticket) {
  await transaction(async connection => {
    await upsertTicket(connection, ticket);
    if (ticket.status === 'PAYMENT_PENDING' || ticket.status === 'CHECKED_OUT') {
      await connection.execute('DELETE FROM parking_bay_claims WHERE ticket_id = ?', [ticket.ticketId]);
    }
  });
}

async function reserveBay(ticketId, ownerEmail, slotId, expiresAt) {
  return transaction(async connection => {
    await lockDatabaseRecord(connection, 'reservations');
    const [ticketRows] = await connection.execute(
      'SELECT payload FROM parking_tickets WHERE ticket_id = ? FOR UPDATE',
      [ticketId]
    );
    if (!ticketRows[0]) throw httpError(404, 'Ticket not found.');
    const ticket = parseJson(ticketRows[0].payload);
    if (ticket.ownerEmail !== ownerEmail) {
      throw httpError(403, 'Only the ticket owner can reserve its parking bay.');
    }
    if (ticket.status !== 'BOOKED') {
      throw httpError(409, 'Enter through the gate before reserving a bay.');
    }

    const now = Date.now();
    const currentExpiry = new Date(ticket.reservationExpiresAt).getTime();
    const currentHoldIsActive = Number.isFinite(currentExpiry) && currentExpiry > now;
    if (ticket.assignedSlot && currentHoldIsActive) {
      if (ticket.assignedSlot === slotId) return ticket;
      throw httpError(
        409,
        `Bay ${ticket.assignedSlot} is already reserved. Wait for its five-minute hold to expire before choosing another bay.`
      );
    }
    if (ticket.assignedSlot && !currentHoldIsActive) {
      await connection.execute('DELETE FROM parking_bay_claims WHERE ticket_id = ?', [ticketId]);
      delete ticket.assignedSlot;
      delete ticket.reservationExpiresAt;
    }

    await connection.execute(
      'DELETE FROM parking_bay_claims WHERE slot_id = ? AND expires_at IS NOT NULL AND expires_at <= UTC_TIMESTAMP(3)',
      [slotId]
    );
    const [slotClaims] = await connection.execute(
      'SELECT ticket_id FROM parking_bay_claims WHERE slot_id = ? FOR UPDATE',
      [slotId]
    );
    if (slotClaims[0] && slotClaims[0].ticket_id !== ticketId) {
      throw httpError(409, `Bay ${slotId} has already been reserved. Choose another available bay.`);
    }
    const [ticketClaims] = await connection.execute(
      'SELECT slot_id, expires_at FROM parking_bay_claims WHERE ticket_id = ? FOR UPDATE',
      [ticketId]
    );
    const otherClaim = ticketClaims.find(claim => claim.slot_id !== slotId);
    if (otherClaim) {
      const claimExpiry = otherClaim.expires_at ? new Date(otherClaim.expires_at).getTime() : NaN;
      if (!Number.isFinite(claimExpiry) || claimExpiry > now) {
        throw httpError(409, `Bay ${otherClaim.slot_id} is already reserved. Choose that bay instead.`);
      }
      await connection.execute('DELETE FROM parking_bay_claims WHERE ticket_id = ?', [ticketId]);
    }

    ticket.assignedSlot = slotId;
    ticket.reservationExpiresAt = expiresAt;
    await connection.execute(
      `INSERT INTO parking_bay_claims (slot_id, ticket_id, expires_at) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE ticket_id = VALUES(ticket_id), expires_at = VALUES(expires_at)`,
      [slotId, ticketId, sqlDate(expiresAt)]
    );
    await upsertTicket(connection, ticket);
    return ticket;
  });
}

async function parkTicket(ticketId, ownerEmail, slotId, now, gracePeriodMs) {
  return transaction(async connection => {
    await lockDatabaseRecord(connection, 'reservations');
    const [ticketRows] = await connection.execute(
      'SELECT payload FROM parking_tickets WHERE ticket_id = ? FOR UPDATE',
      [ticketId]
    );
    if (!ticketRows[0]) throw httpError(404, 'Ticket not found.');
    const ticket = parseJson(ticketRows[0].payload);
    if (ticket.ownerEmail !== ownerEmail) {
      throw httpError(403, 'Only the ticket owner can assign its parking bay.');
    }
    if (ticket.status !== 'BOOKED') {
      throw httpError(409, 'This ticket is not waiting for a bay assignment.');
    }

    const currentExpiry = new Date(ticket.reservationExpiresAt).getTime();
    const holdActive = Number.isFinite(currentExpiry) && currentExpiry > now.getTime();
    if (ticket.assignedSlot && ticket.assignedSlot !== slotId && holdActive) {
      throw httpError(409, `Your ticket has Bay ${ticket.assignedSlot} reserved. Scan that bay's QR code instead.`);
    }
    if (ticket.assignedSlot && !holdActive) {
      await connection.execute('DELETE FROM parking_bay_claims WHERE ticket_id = ?', [ticketId]);
      delete ticket.assignedSlot;
      delete ticket.reservationExpiresAt;
    }

    await connection.execute(
      'DELETE FROM parking_bay_claims WHERE slot_id = ? AND expires_at IS NOT NULL AND expires_at <= UTC_TIMESTAMP(3)',
      [slotId]
    );
    const [slotClaims] = await connection.execute(
      'SELECT ticket_id FROM parking_bay_claims WHERE slot_id = ? FOR UPDATE',
      [slotId]
    );
    if (slotClaims[0] && slotClaims[0].ticket_id !== ticketId) {
      throw httpError(409, `Bay ${slotId} has already been assigned. Scan another available bay.`);
    }
    const [ticketClaims] = await connection.execute(
      'SELECT slot_id, expires_at FROM parking_bay_claims WHERE ticket_id = ? FOR UPDATE',
      [ticketId]
    );
    const otherClaim = ticketClaims.find(claim => claim.slot_id !== slotId);
    if (otherClaim) {
      const claimExpiry = otherClaim.expires_at ? new Date(otherClaim.expires_at).getTime() : NaN;
      if (!Number.isFinite(claimExpiry) || claimExpiry > now.getTime()) {
        throw httpError(409, `Your ticket has Bay ${otherClaim.slot_id} reserved. Scan that bay's QR code instead.`);
      }
      await connection.execute('DELETE FROM parking_bay_claims WHERE ticket_id = ?', [ticketId]);
    }

    const entryTime = new Date(ticket.entryTime).getTime();
    if (!Number.isFinite(entryTime)) {
      throw httpError(409, 'This ticket has no valid gate entry time.');
    }
    const graceExpiryTime = ticket.graceExpiryTime
      ? new Date(ticket.graceExpiryTime)
      : new Date(entryTime + gracePeriodMs);
    const billingStartTime = now < graceExpiryTime ? now.toISOString() : graceExpiryTime.toISOString();
    const parkedTicket = {
      ...ticket,
      assignedSlot: slotId,
      status: 'PARKED',
      parkedAt: now.toISOString(),
      graceExpiryTime: graceExpiryTime.toISOString(),
      billingStartTime
    };
    delete parkedTicket.reservationExpiresAt;
    await connection.execute(
      `INSERT INTO parking_bay_claims (slot_id, ticket_id, expires_at) VALUES (?, ?, NULL)
       ON DUPLICATE KEY UPDATE ticket_id = VALUES(ticket_id), expires_at = NULL`,
      [slotId, ticketId]
    );
    await upsertTicket(connection, parkedTicket);
    return parkedTicket;
  });
}

async function readSensors() {
  const [rows] = await pool.query('SELECT sensor_id, payload FROM parking_sensors');
  return new Map(rows.map(row => [row.sensor_id, parseJson(row.payload)]));
}

async function addSensors(sensors) {
  await transaction(async connection => {
    for (const sensor of sensors) {
      await connection.execute(
        'INSERT IGNORE INTO parking_sensors (sensor_id, payload) VALUES (?, ?)',
        [sensor.id, jsonParameter(sensor)]
      );
    }
  });
}

async function saveSensor(sensor) {
  await pool.execute(
    `INSERT INTO parking_sensors (sensor_id, payload) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
    [sensor.id, jsonParameter(sensor)]
  );
}

async function deleteSensors(sensorIds) {
  if (!sensorIds.length) return;
  await pool.query(
    `DELETE FROM parking_sensors WHERE sensor_id IN (${sensorIds.map(() => '?').join(', ')})`,
    sensorIds
  );
}

async function readFacility() {
  const [rows] = await pool.query('SELECT payload FROM parking_facility WHERE facility_id = 1');
  return rows[0] ? parseJson(rows[0].payload) : null;
}

async function writeFacility(facility) {
  await pool.execute(
    `INSERT INTO parking_facility (facility_id, payload) VALUES (1, ?)
     ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
    [jsonParameter(facility)]
  );
}

async function readLogs() {
  const [rows] = await pool.query('SELECT payload FROM system_logs ORDER BY log_id');
  return rows.map(row => parseJson(row.payload));
}

async function appendLog(entry) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await transaction(async connection => {
        await lockDatabaseRecord(connection, 'logs');
        const [lastRows] = await connection.query('SELECT MAX(log_id) AS last_id FROM system_logs');
        const log = { ...entry, id: Number(lastRows[0].last_id || 0) + 1 };
        await connection.execute(
          'INSERT INTO system_logs (log_id, payload) VALUES (?, ?)',
          [log.id, jsonParameter(log)]
        );
        const [cutoffRows] = await connection.execute(
          `SELECT log_id FROM system_logs ORDER BY log_id DESC LIMIT 1 OFFSET ${MAX_LOGS - 1}`
        );
        if (cutoffRows[0]) {
          await connection.execute('DELETE FROM system_logs WHERE log_id < ?', [cutoffRows[0].log_id]);
        }
        return log;
      });
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY' || attempt === 2) throw error;
    }
  }
  throw new Error('Could not append system log after retrying duplicate IDs.');
}

async function replaceLogs(logs) {
  await transaction(async connection => {
    await lockDatabaseRecord(connection, 'logs');
    await connection.query('DELETE FROM system_logs');
    const recentLogs = logs.slice(-MAX_LOGS);
    for (const log of recentLogs) {
      await connection.execute(
        'INSERT INTO system_logs (log_id, payload) VALUES (?, ?)',
        [log.id, jsonParameter(log)]
      );
    }
  });
}

async function readProfiles() {
  const [rows] = await pool.query('SELECT email, payload FROM parking_profiles');
  return Object.fromEntries(rows.map(row => [row.email, parseJson(row.payload)]));
}

async function saveProfile(profile) {
  await pool.execute(
    `INSERT INTO parking_profiles (email, payload) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
    [profile.email, jsonParameter(profile)]
  );
}

async function readAccounts() {
  const [rows] = await pool.query('SELECT email, payload FROM parking_accounts');
  return Object.fromEntries(rows.map(row => [row.email, parseJson(row.payload)]));
}

async function createAccountWithProfile(account, profile) {
  return transaction(async connection => {
    try {
      await connection.execute(
        'INSERT INTO parking_accounts (email, payload) VALUES (?, ?)',
        [account.email, jsonParameter(account)]
      );
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return false;
      throw error;
    }
    await connection.execute(
      `INSERT INTO parking_profiles (email, payload) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
      [profile.email, jsonParameter(profile)]
    );
    return true;
  });
}

async function readSystemSettings() {
  const [rows] = await pool.execute(
    'SELECT payload FROM parking_system_settings WHERE settings_id = 1'
  );
  if (!rows[0]) return { demoAccountsEnabled: false };
  const settings = parseJson(rows[0].payload);
  return { demoAccountsEnabled: settings.demoAccountsEnabled === true };
}

async function writeSystemSettings(settings) {
  await pool.execute(
    `INSERT INTO parking_system_settings (settings_id, payload) VALUES (1, ?)
     ON DUPLICATE KEY UPDATE payload = VALUES(payload)`,
    [jsonParameter(settings)]
  );
}

function isoDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizedTicketFromRow(row) {
  if (!row) return null;
  const ticket = {
    ticketId: row.booking_id,
    plate: row.booking_plate,
    driverName: row.booking_name,
    ownerEmail: row.user_email,
    vehicleType: row.booking_vehicle_type,
    status: row.booking_status
  };
  const dateFields = [
    ['createdAt', row.booking_date],
    ['entryTime', row.entry_time],
    ['parkedAt', row.parked_at],
    ['graceExpiryTime', row.grace_expiry_time],
    ['billingStartTime', row.billing_start_time],
    ['exitTime', row.exit_time],
    ['reservationExpiresAt', row.reservation_expires_at]
  ];
  for (const [key, value] of dateFields) {
    const parsed = isoDate(value);
    if (parsed) ticket[key] = parsed;
  }
  if (row.booking_type) ticket.bookingType = row.booking_type;
  if (row.slot_id) ticket.assignedSlot = row.slot_id;
  ticket.isEarlyBooking = Boolean(row.is_early_booking);
  ticket.evBookingStatus = row.early_booking_status || 'NONE';
  if (row.early_booking_minutes !== null && row.early_booking_minutes !== undefined) {
    ticket.earlyBookingMinutes = Number(row.early_booking_minutes);
  }
  if (row.total_duration_sec !== null && row.total_duration_sec !== undefined) {
    ticket.totalDurationSec = Number(row.total_duration_sec);
  }
  if (row.total_fare !== null && row.total_fare !== undefined) {
    ticket.totalFare = Number(row.total_fare);
  }
  const paymentStatus = row.payment_row_status;
  if (paymentStatus) ticket.paymentStatus = paymentStatus;
  if (row.payment_method) ticket.paymentMethod = row.payment_method;
  if (row.payment_provider) ticket.paymentProvider = row.payment_provider;
  if (paymentStatus === 'PAID' && row.payment_date) ticket.paidAt = isoDate(row.payment_date);
  const transactionId = row.payment_transaction_id;
  if (transactionId) ticket.transactionId = transactionId;
  return ticket;
}

async function selectNormalizedTicket(connection, ticketId) {
  const [rows] = await connection.execute(
    `SELECT b.booking_id, b.booking_name, b.booking_date, b.booking_type, b.booking_status,
       b.booking_plate, b.booking_vehicle_type, p.slot_id, p.reservation_expires_at,
       p.is_early_booking, p.early_booking_minutes, p.early_booking_status,
       p.entry_time, p.parked_at, p.grace_expiry_time, p.billing_start_time, p.exit_time,
       p.total_duration_sec, p.total_fare, u.user_email, pay.payment_method, pay.payment_provider,
       pay.payment_status AS payment_row_status,
       pay.payment_date, pay.transaction_id AS payment_transaction_id
     FROM bookings b
     JOIN users u ON u.user_id = b.booking_user_id
     LEFT JOIN parking p ON p.booking_id = b.booking_id
     LEFT JOIN payments pay ON pay.booking_id = b.booking_id
     WHERE b.booking_id = ?`,
    [ticketId]
  );
  return normalizedTicketFromRow(rows[0]);
}

async function ensureRuntimeUser(connection, email, name) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const [existing] = await connection.execute(
    'SELECT user_id FROM users WHERE user_email = ?',
    [normalizedEmail]
  );
  if (existing[0]) return existing[0].user_id;
  const [admin] = await connection.execute(
    'SELECT admin_id FROM admins WHERE admin_email = ?',
    [normalizedEmail]
  );
  if (admin[0]) throw httpError(409, 'A parking ticket owner must have a driver account.');
  const userId = crypto.randomUUID();
  await connection.execute(
    `INSERT INTO users
      (user_id, user_name, user_phone_no, user_email, user_password_hash, user_password_salt,
       user_nid, user_license_number, user_notes)
     VALUES (?, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL)`,
    [userId, String(name || normalizedAccountName(normalizedEmail)).slice(0, 80), normalizedEmail]
  );
  return userId;
}

async function upsertNormalizedTicket(connection, ticket) {
  const email = String(ticket.ownerEmail || '').trim().toLowerCase();
  const userId = await ensureRuntimeUser(connection, email, ticket.driverName);
  const plate = String(ticket.plate || '').trim().toUpperCase();
  const vehicleType = String(ticket.vehicleType || 'Sedan');
  const vehicleId = await getOrCreateVehicle(connection, userId, plate, vehicleType);
  const bookingName = String(ticket.driverName || normalizedAccountName(email)).slice(0, 80);
  const bookingType = String(ticket.bookingType || (/^EV\b/i.test(vehicleType) ? 'EV_CHARGING' : 'RESERVE')).toUpperCase();

  await connection.execute(
    `INSERT INTO bookings
      (booking_id, booking_user_id, booking_vehicle_id, booking_name, booking_date,
       booking_type, booking_status, booking_plate, booking_vehicle_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE booking_user_id = VALUES(booking_user_id),
       booking_vehicle_id = VALUES(booking_vehicle_id), booking_name = VALUES(booking_name),
       booking_date = VALUES(booking_date), booking_type = VALUES(booking_type),
       booking_status = VALUES(booking_status), booking_plate = VALUES(booking_plate),
       booking_vehicle_type = VALUES(booking_vehicle_type)`,
    [
      ticket.ticketId,
      userId,
      vehicleId,
      bookingName,
      sqlDate(ticket.createdAt),
      bookingType,
      String(ticket.status || 'READY'),
      plate,
      vehicleType
    ]
  );

  await connection.execute(
    `INSERT INTO parking
      (parking_id, booking_id, user_id, parking_name, slot_id, parking_date,
       parking_time, parking_end_time, parking_status, reservation_expires_at,
       entry_time, parked_at, grace_expiry_time, billing_start_time, exit_time,
       total_duration_sec, total_fare, is_early_booking, early_booking_minutes,
       early_booking_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), parking_name = VALUES(parking_name),
       slot_id = VALUES(slot_id), parking_date = VALUES(parking_date),
       parking_time = VALUES(parking_time), parking_end_time = VALUES(parking_end_time),
       parking_status = VALUES(parking_status), reservation_expires_at = VALUES(reservation_expires_at),
       entry_time = VALUES(entry_time), parked_at = VALUES(parked_at),
       grace_expiry_time = VALUES(grace_expiry_time), billing_start_time = VALUES(billing_start_time),
       exit_time = VALUES(exit_time), total_duration_sec = VALUES(total_duration_sec),
       total_fare = VALUES(total_fare), is_early_booking = VALUES(is_early_booking),
       early_booking_minutes = VALUES(early_booking_minutes),
       early_booking_status = VALUES(early_booking_status)`,
    [
      ticket.ticketId,
      ticket.ticketId,
      userId,
      bookingName,
      ticket.assignedSlot || null,
      sqlDate(ticket.entryTime || ticket.createdAt),
      sqlDate(ticket.parkedAt || ticket.entryTime),
      sqlDate(ticket.exitTime),
      String(ticket.status || 'READY'),
      sqlDate(ticket.reservationExpiresAt),
      sqlDate(ticket.entryTime),
      sqlDate(ticket.parkedAt),
      sqlDate(ticket.graceExpiryTime),
      sqlDate(ticket.billingStartTime),
      sqlDate(ticket.exitTime),
      Number.isFinite(Number(ticket.totalDurationSec)) ? Number(ticket.totalDurationSec) : null,
      Number.isFinite(Number(ticket.totalFare)) ? Number(ticket.totalFare) : null,
      ticket.isEarlyBooking === true,
      ticket.earlyBookingMinutes !== null
        && ticket.earlyBookingMinutes !== undefined
        && Number.isInteger(Number(ticket.earlyBookingMinutes))
        ? Number(ticket.earlyBookingMinutes)
        : null,
      ticket.evBookingStatus || 'NONE'
    ]
  );

  if (ticket.paymentStatus || ticket.paymentMethod || ticket.transactionId) {
    const provider = String(ticket.paymentProvider || '').toUpperCase();
    const paymentType = ticket.paymentMethod === 'CASH'
      ? 'CASH'
      : ticket.paymentMethod === 'ONLINE'
        ? (['VISA', 'MASTERCARD', 'AMEX'].includes(provider) ? 'CARD' : 'MFS')
        : 'PENDING';
    await connection.execute(
      `INSERT INTO payments
        (payment_id, booking_id, user_id, payment_type, payment_method, payment_provider,
         payment_status, payment_date, amount, transaction_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), payment_type = VALUES(payment_type),
         payment_method = VALUES(payment_method), payment_provider = VALUES(payment_provider),
         payment_status = VALUES(payment_status), payment_date = VALUES(payment_date),
         amount = VALUES(amount), transaction_id = VALUES(transaction_id)`,
      [
        `PAY-${ticket.ticketId}`,
        ticket.ticketId,
        userId,
        paymentType,
        ticket.paymentMethod || null,
        ticket.paymentProvider || null,
        ticket.paymentStatus || 'PENDING',
        sqlDate(ticket.paidAt || ticket.exitTime),
        Number.isFinite(Number(ticket.totalFare)) ? Number(ticket.totalFare) : null,
        ticket.transactionId || null
      ]
    );
  }
}

async function cleanupExpiredNormalizedTickets() {
  if (!expiredTicketCleanupPromise) {
    expiredTicketCleanupPromise = transaction(async connection => {
      await lockDatabaseRecord(connection, 'reservations');
      const [expired] = await connection.query(
        `SELECT p.booking_id, p.is_early_booking, p.early_booking_status,
           p.reservation_expires_at, b.booking_user_id
         FROM parking p JOIN bookings b ON b.booking_id = p.booking_id
         WHERE p.parking_status IN ('READY', 'BOOKED')
           AND p.reservation_expires_at IS NOT NULL
           AND p.reservation_expires_at <= UTC_TIMESTAMP(3)
         FOR UPDATE`
      );
      for (const row of expired) {
        if (row.is_early_booking && row.early_booking_status !== 'ARRIVED') {
          await recordMissedEvBooking(
            connection,
            row.booking_user_id,
            row.reservation_expires_at
          );
        }
        await connection.execute(
          `UPDATE parking
           SET early_booking_status = CASE
               WHEN is_early_booking AND early_booking_status <> 'ARRIVED' THEN 'MISSED'
               ELSE early_booking_status
             END,
             slot_id = NULL, reservation_expires_at = NULL,
             is_early_booking = FALSE, early_booking_minutes = NULL
           WHERE booking_id = ?`,
          [row.booking_id]
        );
      }
    }).finally(() => {
      expiredTicketCleanupPromise = null;
    });
  }
  await expiredTicketCleanupPromise;
}

async function readNormalizedTickets() {
  const [expiredCandidates] = await pool.query(
    `SELECT 1
     FROM parking
     WHERE parking_status IN ('READY', 'BOOKED')
       AND reservation_expires_at IS NOT NULL
       AND reservation_expires_at <= UTC_TIMESTAMP(3)
     LIMIT 1`
  );
  if (expiredCandidates.length) await cleanupExpiredNormalizedTickets();

  const [rows] = await pool.query(
    `SELECT b.booking_id, b.booking_name, b.booking_date, b.booking_type, b.booking_status,
       b.booking_plate, b.booking_vehicle_type, p.slot_id, p.reservation_expires_at,
       p.is_early_booking, p.early_booking_minutes, p.early_booking_status,
       p.entry_time, p.parked_at, p.grace_expiry_time, p.billing_start_time, p.exit_time,
       p.total_duration_sec, p.total_fare, u.user_email,
       pay.payment_method, pay.payment_provider, pay.payment_status AS payment_row_status,
       pay.payment_date, pay.transaction_id AS payment_transaction_id
     FROM bookings b JOIN users u ON u.user_id = b.booking_user_id
     LEFT JOIN parking p ON p.booking_id = b.booking_id
     LEFT JOIN payments pay ON pay.booking_id = b.booking_id
     ORDER BY b.booking_id`
  );
  return new Map(rows.map(row => {
    const ticket = normalizedTicketFromRow(row);
    return [ticket.ticketId, ticket];
  }));
}

async function saveNormalizedTicket(ticket) {
  await transaction(async connection => {
    await upsertNormalizedTicket(connection, ticket);
  });
}

async function reserveNormalizedBay(ticketId, ownerEmail, slotId, expiresAt, earlyBooking = false, durationMinutes = 5) {
  return transaction(async connection => {
    await lockDatabaseRecord(connection, 'reservations');
    const [locked] = await connection.execute(
      `SELECT b.booking_id, b.booking_user_id, b.booking_type, b.booking_vehicle_type,
         b.booking_vehicle_id, v.ev_early_booking_enabled
       FROM bookings b LEFT JOIN vehicles v ON v.vehicle_id = b.booking_vehicle_id
       WHERE b.booking_id = ? FOR UPDATE`,
      [ticketId]
    );
    if (!locked[0]) throw httpError(404, 'Ticket not found.');
    const ticket = await selectNormalizedTicket(connection, ticketId);
    if (ticket.ownerEmail !== ownerEmail) {
      throw httpError(403, 'Only the ticket owner can reserve its parking bay.');
    }
    if (earlyBooking) {
      if (
        ticket.status !== 'READY'
        || locked[0].booking_type !== 'EV_CHARGING'
        || !/^EV\s+(SUV|SEDAN|MOTORCYCLE)$/i.test(locked[0].booking_vehicle_type)
        || !locked[0].ev_early_booking_enabled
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
      if (ticket.assignedSlot === slotId) return ticket;
      throw httpError(
        409,
        `Bay ${ticket.assignedSlot} is already reserved. Wait for its five-minute hold to expire before choosing another bay.`
      );
    }
    if (ticket.assignedSlot && !holdActive) {
      if (ticket.isEarlyBooking) {
        throw httpError(409, 'Your EV booking expired. Refresh your bay map and check your remaining lives before booking again.');
      }
      ticket.assignedSlot = null;
      ticket.reservationExpiresAt = null;
      ticket.isEarlyBooking = false;
      delete ticket.earlyBookingMinutes;
    }
    if (earlyBooking) {
      const lives = await ensureEvBookingLives(connection, locked[0].booking_user_id);
      if (lives.remaining <= 0) {
        throw httpError(409, 'You have used all 3 EV early-booking lives this month. They reset next month.');
      }
      const cooldownUntil = new Date(lives.cooldownUntil).getTime();
      if (Number.isFinite(cooldownUntil) && cooldownUntil > now) {
        const remainingSeconds = Math.ceil((cooldownUntil - now) / 1000);
        const remainingMinutes = Math.floor(remainingSeconds / 60);
        const seconds = remainingSeconds % 60;
        const waitTime = remainingMinutes > 0
          ? `${remainingMinutes}m ${seconds}s`
          : `${seconds}s`;
        throw httpError(429, `An EV booking timeout put your account on cooldown. Try again in ${waitTime}.`);
      }
    }
    const [slotClaims] = await connection.execute(
      `SELECT booking_id FROM parking
       WHERE slot_id = ? AND booking_id <> ?
         AND (parking_status = 'PARKED'
           OR (parking_status IN ('READY', 'BOOKED')
             AND (reservation_expires_at IS NULL OR reservation_expires_at > UTC_TIMESTAMP(3))))
       FOR UPDATE`,
      [slotId, ticketId]
    );
    if (slotClaims[0]) {
      throw httpError(409, `Bay ${slotId} has already been reserved. Choose another available bay.`);
    }
    ticket.assignedSlot = slotId;
    ticket.reservationExpiresAt = expiresAt;
    ticket.isEarlyBooking = earlyBooking;
    if (earlyBooking) {
      ticket.earlyBookingMinutes = durationMinutes;
      ticket.evBookingStatus = 'ACTIVE';
    }
    else delete ticket.earlyBookingMinutes;
    await upsertNormalizedTicket(connection, ticket);
    return ticket;
  });
}

async function parkNormalizedTicket(ticketId, ownerEmail, slotId, now, gracePeriodMs) {
  return transaction(async connection => {
    await lockDatabaseRecord(connection, 'reservations');
    const [locked] = await connection.execute(
      'SELECT booking_id, booking_user_id FROM bookings WHERE booking_id = ? FOR UPDATE',
      [ticketId]
    );
    if (!locked[0]) throw httpError(404, 'Ticket not found.');
    const ticket = await selectNormalizedTicket(connection, ticketId);
    if (ticket.ownerEmail !== ownerEmail) {
      throw httpError(403, 'Only the ticket owner can assign its parking bay.');
    }
    if (ticket.status !== 'BOOKED') {
      throw httpError(409, 'This ticket is not waiting for a bay assignment.');
    }
    const holdExpiry = new Date(ticket.reservationExpiresAt).getTime();
    const holdActive = Number.isFinite(holdExpiry) && holdExpiry > now.getTime();
    if (ticket.isEarlyBooking && !holdActive) {
      if (ticket.evBookingStatus !== 'ARRIVED') {
        await recordMissedEvBooking(
          connection,
          locked[0].booking_user_id,
          ticket.reservationExpiresAt
        );
        ticket.evBookingStatus = 'MISSED';
      }
      ticket.isEarlyBooking = false;
      delete ticket.earlyBookingMinutes;
    }
    if (ticket.assignedSlot && ticket.assignedSlot !== slotId && holdActive) {
      throw httpError(409, `Your ticket has Bay ${ticket.assignedSlot} reserved. Scan that bay's QR code instead.`);
    }
    const [slotClaims] = await connection.execute(
      `SELECT booking_id FROM parking
       WHERE slot_id = ? AND booking_id <> ?
         AND (parking_status = 'PARKED'
           OR (parking_status IN ('READY', 'BOOKED')
             AND (reservation_expires_at IS NULL OR reservation_expires_at > UTC_TIMESTAMP(3))))
       FOR UPDATE`,
      [slotId, ticketId]
    );
    if (slotClaims[0]) {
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
    await upsertNormalizedTicket(connection, parkedTicket);
    return parkedTicket;
  });
}

async function readNormalizedSensors() {
  const [rows] = await pool.query(
    'SELECT sensor_id, sensor_type, sensor_name, slot_id, status, admin_closed FROM sensors'
  );
  return new Map(rows.map(row => [row.sensor_id, {
    id: row.sensor_id,
    type: row.sensor_type,
    name: row.sensor_name,
    slotId: row.slot_id,
    status: row.status,
    adminClosed: Boolean(row.admin_closed)
  }]));
}

async function ensureSensorSlotExists(connection, slotId) {
  if (!await facilitySlotExists(connection, slotId)) {
    throw httpError(409, `Parking bay ${slotId} is not configured in the facility.`);
  }
}

async function saveNormalizedSensor(sensor) {
  const slotId = sensor.slotId || sensor.id;
  await transaction(async connection => {
    await ensureSensorSlotExists(connection, slotId);
    await connection.execute(
      `INSERT INTO sensors
        (sensor_id, sensor_type, sensor_name, slot_id, status, admin_closed)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE sensor_type = VALUES(sensor_type), sensor_name = VALUES(sensor_name),
         slot_id = VALUES(slot_id), status = VALUES(status), admin_closed = VALUES(admin_closed)`,
      [
        sensor.id,
        sensor.type || 'ULTRASONIC',
        sensor.name || sensor.id,
        slotId,
        sensor.status || 'FUNCTIONING',
        sensor.adminClosed === true
      ]
    );
  });
}

async function addNormalizedSensors(sensorList) {
  await transaction(async connection => {
    for (const sensor of sensorList) {
      const slotId = sensor.slotId || sensor.id;
      await ensureSensorSlotExists(connection, slotId);
      await connection.execute(
        `INSERT IGNORE INTO sensors
          (sensor_id, sensor_type, sensor_name, slot_id, status, admin_closed)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [sensor.id, sensor.type || 'ULTRASONIC', sensor.name || sensor.id,
          slotId, sensor.status || 'FUNCTIONING', sensor.adminClosed === true]
      );
    }
  });
}

async function deleteNormalizedSensors(sensorIds) {
  if (!sensorIds.length) return;
  await pool.query(
    `DELETE FROM sensors WHERE sensor_id IN (${sensorIds.map(() => '?').join(', ')})`,
    sensorIds
  );
}

async function readFacilityGroups(connection) {
  const [rows] = await connection.query(
    `SELECT deck_level, zone_code, zone_name, bay_type, number_of_bays, bays
     FROM ${FACILITY_INFORMATION_TABLE}
     ORDER BY deck_level, zone_code, bay_type`
  );
  return rows.map(row => ({
    level: Number(row.deck_level),
    code: row.zone_code,
    zoneName: row.zone_name,
    bayType: row.bay_type,
    numberOfBays: Number(row.number_of_bays),
    bays: parseJson(row.bays)
  }));
}

function facilityGroupKey(level, zoneCode, bayType) {
  return `${Number(level)}\u0000${zoneCode}\u0000${bayType}`;
}

async function readNormalizedFacility(connection = pool) {
  const rows = await readFacilityGroups(connection);
  const decksByLevel = new Map();
  const zonesByKey = new Map();
  for (const row of rows) {
    if (!decksByLevel.has(row.level)) {
      decksByLevel.set(row.level, { level: row.level, zones: [] });
    }
    if (!row.code) continue;
    const key = `${row.level}:${row.code}`;
    if (!zonesByKey.has(key)) {
      const zone = { name: row.zoneName, code: row.code, slots: [] };
      zonesByKey.set(key, zone);
      decksByLevel.get(row.level).zones.push(zone);
    }
    const zone = zonesByKey.get(key);
    for (const bay of row.bays) {
      zone.slots.push({
        id: bay.id,
        name: bay.name,
        type: row.bayType || 'Sedan'
      });
    }
  }
  for (const deck of decksByLevel.values()) {
    deck.zones.sort((a, b) => a.code.localeCompare(b.code));
    for (const zone of deck.zones) zone.slots.sort((a, b) => a.id.localeCompare(b.id));
  }
  return { decks: [...decksByLevel.values()].sort((a, b) => a.level - b.level) };
}

async function persistNormalizedFacility(connection, facility) {
  const { groups, bayIds } = buildFacilityGroups(facility);
  const desiredGroups = new Set(groups.map(group =>
    facilityGroupKey(group.level, group.code, group.bayType)
  ));
  for (const group of groups) await upsertFacilityGroup(connection, group);

  const storedGroups = await readFacilityGroups(connection);
  const storedBayIds = new Set(storedGroups.flatMap(group => group.bays.map(bay => bay.id)));
  for (const bayId of storedBayIds) {
    if (!bayIds.has(bayId)) {
      await connection.execute('DELETE FROM sensors WHERE slot_id = ?', [bayId]);
    }
  }
  for (const group of storedGroups) {
    if (desiredGroups.has(facilityGroupKey(group.level, group.code, group.bayType))) continue;
    await connection.execute(
      `DELETE FROM ${FACILITY_INFORMATION_TABLE}
       WHERE deck_level = ? AND zone_code = ? AND bay_type = ?`,
      [group.level, group.code, group.bayType]
    );
  }
}

async function writeNormalizedFacility(facility) {
  await transaction(connection => persistNormalizedFacility(connection, facility));
}

function convertLegacyFacilityBayTypes(facility) {
  const currentBayTypeByLegacyType = {
    Standard: 'Sedan',
    'EV Charge': 'EV Sedan/SUV',
    'EV Sedan/EV SUV': 'EV Sedan/SUV'
  };
  let changed = false;
  for (const deck of facility.decks) {
    for (const zone of deck.zones) {
      for (const slot of zone.slots) {
        const currentType = currentBayTypeByLegacyType[slot.type];
        if (!currentType) continue;
        slot.type = currentType;
        changed = true;
      }
    }
  }
  return changed;
}

async function migrateLegacyFacilityBayTypes() {
  await transaction(async connection => {
    const facility = await readNormalizedFacility(connection);
    if (convertLegacyFacilityBayTypes(facility)) {
      await persistNormalizedFacility(connection, facility);
    }
  });
}

async function readNormalizedProfiles() {
  const profiles = {};
  const [users] = await pool.query(
    `SELECT u.user_email, u.user_name, u.user_phone_no, u.user_nid, u.user_license_number,
       u.user_notes, v.vehicle_license_number, v.vehicle_manufacturer, v.vehicle_type,
       v.ev_early_booking_enabled
     FROM users u LEFT JOIN vehicles v ON v.user_id = u.user_id AND v.is_primary = TRUE
     ORDER BY u.user_email`
  );
  for (const row of users) {
    profiles[row.user_email] = {
      email: row.user_email,
      fullName: row.user_name,
      phone: row.user_phone_no || '',
      driverLicenseNumber: row.user_license_number || '',
      nidNumber: row.user_nid || '',
      plate: row.vehicle_license_number || '',
      manufacturer: row.vehicle_manufacturer || '',
      vehicleType: row.vehicle_type || 'Sedan',
      evEarlyBookingEnabled: Boolean(row.ev_early_booking_enabled),
      notes: row.user_notes || ''
    };
  }
  const [admins] = await pool.query(
    `SELECT admin_id, admin_name, admin_email, department, facility_name, facility_location, contact_number
     FROM admins ORDER BY admin_email`
  );
  for (const row of admins) {
    profiles[row.admin_email] = {
      email: row.admin_email,
      role: 'ADMIN',
      fullName: row.admin_name,
      adminId: row.admin_id,
      department: row.department || '',
      facilityName: row.facility_name || '',
      location: row.facility_location || '',
      phone: row.contact_number || ''
    };
  }
  return profiles;
}

async function readEvBookingLives(email) {
  return transaction(async connection => {
    const [users] = await connection.execute(
      'SELECT user_id FROM users WHERE user_email = ? FOR UPDATE',
      [String(email || '').trim().toLowerCase()]
    );
    if (!users[0]) throw httpError(404, 'Driver account not found.');
    return ensureEvBookingLives(connection, users[0].user_id);
  });
}

function decimalToMinorUnits(value) {
  const match = String(value).trim().match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!match) throw new Error(`Invalid monetary amount returned by the database: ${value}`);
  const fraction = (match[3] || '').padEnd(2, '0').slice(0, 2);
  const amount = BigInt(match[2]) * 100n + BigInt(fraction || '0');
  return match[1] === '-' ? -amount : amount;
}

function minorUnitsToDecimal(value) {
  const sign = value < 0n ? '-' : '';
  const absoluteValue = value < 0n ? -value : value;
  return `${sign}${absoluteValue / 100n}.${String(absoluteValue % 100n).padStart(2, '0')}`;
}

async function readAdminRevenueReport() {
  return transaction(async connection => {
    const [parkingRows] = await connection.execute(
      `SELECT pay.payment_id, pay.booking_id, pay.payment_date, pay.amount,
         pay.payment_method, pay.payment_provider, pay.transaction_id
       FROM payments pay
       WHERE pay.payment_status = 'PAID' AND pay.amount > 0
       ORDER BY pay.payment_date DESC, pay.payment_id DESC`
    );
    const [lifePurchaseRows] = await connection.execute(
      `SELECT purchase_id, lives_added, payment_date, amount, payment_method,
         payment_provider, transaction_id
       FROM ev_booking_life_purchases
       WHERE payment_status = 'PAID' AND amount > 0
       ORDER BY payment_date DESC, purchase_id DESC`
    );

    const entries = [
      ...parkingRows.map(row => ({
        source: 'PARKING',
        referenceId: row.booking_id,
        paymentId: row.payment_id,
        amountMinor: decimalToMinorUnits(row.amount),
        paidAt: isoDate(row.payment_date),
        paymentMethod: row.payment_method || '',
        paymentProvider: row.payment_provider || '',
        transactionId: row.transaction_id || ''
      })),
      ...lifePurchaseRows.map(row => ({
        source: 'EV_LIFE_TOP_UP',
        referenceId: row.purchase_id,
        livesAdded: Number(row.lives_added),
        amountMinor: decimalToMinorUnits(row.amount),
        paidAt: isoDate(row.payment_date),
        paymentMethod: row.payment_method || '',
        paymentProvider: row.payment_provider || '',
        transactionId: row.transaction_id || ''
      }))
    ].sort((first, second) => {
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
      const month = entry.paidAt.slice(0, 7);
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

async function purchaseEvBookingLives(email, purchaseId, paymentProvider) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPurchaseId = String(purchaseId || '').trim();
  const provider = String(paymentProvider || '').trim().toUpperCase();
  const supportedProviders = ['VISA', 'MASTERCARD', 'AMEX', 'BKASH', 'ROCKET', 'NAGAD', 'UPAY'];

  if (!/^[A-Za-z0-9_-]{16,64}$/.test(normalizedPurchaseId)) {
    throw httpError(400, 'A valid purchase request ID is required.');
  }
  if (!supportedProviders.includes(provider)) {
    throw httpError(400, 'Choose a supported card or mobile financial service provider.');
  }

  return transaction(async connection => {
    const [users] = await connection.execute(
      'SELECT user_id FROM users WHERE user_email = ? FOR UPDATE',
      [normalizedEmail]
    );
    if (!users[0]) throw httpError(404, 'Driver account not found.');
    const userId = users[0].user_id;

    const [primaryVehicles] = await connection.execute(
      'SELECT vehicle_type FROM vehicles WHERE user_id = ? AND is_primary = TRUE FOR UPDATE',
      [userId]
    );
    if (!primaryVehicles.some(vehicle => /^EV\s+(SUV|SEDAN|MOTORCYCLE)$/i.test(String(vehicle.vehicle_type || '')))) {
      throw httpError(403, 'EV booking-life top-ups are available only for EV drivers.');
    }

    const [existingPurchases] = await connection.execute(
      `SELECT purchase_id, user_id, month_key, lives_added, amount, payment_provider, transaction_id
       FROM ev_booking_life_purchases WHERE purchase_id = ? FOR UPDATE`,
      [normalizedPurchaseId]
    );
    const existingPurchase = existingPurchases[0];
    if (existingPurchase) {
      if (existingPurchase.user_id !== userId || existingPurchase.payment_provider !== provider) {
        throw httpError(409, 'This purchase request was already used.');
      }
      const lives = await ensureEvBookingLives(connection, userId);
      return {
        ...lives,
        purchase: {
          purchaseId: existingPurchase.purchase_id,
          livesAdded: Number(existingPurchase.lives_added),
          amount: Number(existingPurchase.amount),
          paymentMethod: 'ONLINE',
          paymentProvider: existingPurchase.payment_provider,
          transactionId: existingPurchase.transaction_id,
          replayed: true
        }
      };
    }

    const lives = await ensureEvBookingLives(connection, userId);
    if (lives.remaining !== 0) {
      throw httpError(409, 'You can restore booking lives only after all three monthly lives are used.');
    }

    const transactionId = `DEMO-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    await connection.execute(
      `INSERT INTO ev_booking_life_purchases
        (purchase_id, user_id, month_key, lives_added, amount, payment_method, payment_provider,
         payment_status, payment_date, transaction_id)
       VALUES (?, ?, ?, 3, 100.00, 'ONLINE', ?, 'PAID', CURRENT_TIMESTAMP(3), ?)`,
      [normalizedPurchaseId, userId, lives.month, provider, transactionId]
    );
    await connection.execute(
      `UPDATE ev_booking_lives SET lives_remaining = 3
       WHERE user_id = ? AND month_key = ? AND lives_remaining = 0`,
      [userId, lives.month]
    );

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

async function saveNormalizedProfile(profile) {
  await transaction(async connection => {
    const email = String(profile.email || '').trim().toLowerCase();
    if (profile.role === 'ADMIN') {
      const [existing] = await connection.execute(
        'SELECT admin_id FROM admins WHERE admin_email = ?',
        [email]
      );
      const adminId = String(profile.adminId || existing[0]?.admin_id || `ADMIN-${crypto.randomUUID()}`).slice(0, 64);
      await connection.execute(
        `INSERT INTO admins
          (admin_id, admin_name, admin_email, department, facility_name, facility_location, contact_number)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE admin_name = VALUES(admin_name), department = VALUES(department),
           facility_name = VALUES(facility_name), facility_location = VALUES(facility_location),
           contact_number = VALUES(contact_number)`,
        [adminId, profile.fullName || 'Facility Administrator', email,
          profile.department || null, profile.facilityName || null,
          profile.location || null, profile.phone || null]
      );
      return;
    }

    const userId = await ensureRuntimeUser(connection, email, profile.fullName);
    await connection.execute(
      `UPDATE users SET user_name = ?, user_phone_no = ?, user_nid = ?, user_license_number = ?, user_notes = ?
       WHERE user_id = ?`,
      [String(profile.fullName || '').slice(0, 80), profile.phone || null,
        profile.nidNumber || null, profile.driverLicenseNumber || null, profile.notes || null, userId]
    );
    const plate = String(profile.plate || '').trim().toUpperCase();
    if (plate) {
      await connection.execute('UPDATE vehicles SET is_primary = FALSE WHERE user_id = ?', [userId]);
      await getOrCreateVehicle(
        connection,
        userId,
        plate,
        profile.vehicleType || 'Sedan',
        profile.vehicleName || null,
        true,
        profile.manufacturer || null,
        profile.evEarlyBookingEnabled === true
      );
    }
  });
}

async function readNormalizedAccounts() {
  const [users] = await pool.query(
    `SELECT user_email AS email, user_name AS name, user_password_hash AS passwordHash,
       user_password_salt AS passwordSalt, user_approval_status AS approvalStatus
     FROM users WHERE user_password_hash IS NOT NULL`
  );
  const [admins] = await pool.query(
    `SELECT admin_email AS email, admin_name AS name, admin_password_hash AS passwordHash,
       admin_password_salt AS passwordSalt FROM admins WHERE admin_password_hash IS NOT NULL`
  );
  const accounts = {};
  for (const row of users) accounts[row.email] = { ...row, role: 'USER' };
  for (const row of admins) accounts[row.email] = { ...row, role: 'ADMIN' };
  return accounts;
}

async function readAdminUsers() {
  const [rows] = await pool.query(
    `SELECT u.user_email, u.user_name, u.user_phone_no, u.user_license_number,
       u.user_nid, u.user_notes, u.user_approval_status,
       v.vehicle_manufacturer, v.vehicle_type, v.ev_early_booking_enabled
     FROM users u
     LEFT JOIN vehicles v ON v.user_id = u.user_id AND v.is_primary = TRUE
     ORDER BY FIELD(u.user_approval_status, 'PENDING', 'APPROVED', 'DEACTIVATED'),
       u.user_name, u.user_email`
  );
  return rows.map(row => ({
    email: row.user_email,
    fullName: row.user_name,
    phone: row.user_phone_no || '',
    driverLicenseNumber: row.user_license_number || '',
    nidNumber: row.user_nid || '',
    manufacturer: row.vehicle_manufacturer || '',
    vehicleType: row.vehicle_type || '',
    evEarlyBookingEnabled: Boolean(row.ev_early_booking_enabled),
    notes: row.user_notes || '',
    approvalStatus: row.user_approval_status
  }));
}

async function setUserApprovalStatus(email, approvalStatus) {
  if (!['APPROVED', 'DEACTIVATED'].includes(approvalStatus)) {
    throw httpError(400, 'User status must be APPROVED or DEACTIVATED.');
  }
  return transaction(async connection => {
    await lockDatabaseRecord(connection, 'accounts');
    const [users] = await connection.execute(
      'SELECT user_id FROM users WHERE user_email = ? FOR UPDATE',
      [String(email || '').trim().toLowerCase()]
    );
    if (!users[0]) throw httpError(404, 'Driver account not found.');
    await connection.execute(
      'UPDATE users SET user_approval_status = ? WHERE user_id = ?',
      [approvalStatus, users[0].user_id]
    );
    return approvalStatus;
  });
}

async function deleteUserAccount(email, dataDirectory = __dirname) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  let backupSnapshots;
  try {
    backupSnapshots = readLegacyUserBackupSnapshot(dataDirectory);
  } catch (error) {
    error.statusCode = 500;
    error.publicMessage = 'Could not read the local migration backups. No account data was deleted. Check the server logs.';
    throw error;
  }
  const deletion = await transaction(async connection => {
    await lockDatabaseRecord(connection, 'accounts');
    const [users] = await connection.execute(
      'SELECT user_id FROM users WHERE user_email = ? FOR UPDATE',
      [normalizedEmail]
    );
    if (!users[0]) {
      return { accountDeleted: false, ticketIds: [], counts: {} };
    }

    const userId = users[0].user_id;
    const [bookings] = await connection.execute(
      'SELECT booking_id, booking_status FROM bookings WHERE booking_user_id = ? FOR UPDATE',
      [userId]
    );
    if (bookings.some(booking => booking.booking_status !== 'CHECKED_OUT')) {
      throw httpError(409, 'Finish or settle this user’s active pass before permanently deleting the account.');
    }

    const [payments] = await connection.execute(
      'DELETE FROM payments WHERE user_id = ?',
      [userId]
    );
    const [lifePurchases] = await connection.execute(
      'DELETE FROM ev_booking_life_purchases WHERE user_id = ?',
      [userId]
    );
    const [parking] = await connection.execute(
      'DELETE FROM parking WHERE user_id = ?',
      [userId]
    );
    const [deletedBookings] = await connection.execute(
      'DELETE FROM bookings WHERE booking_user_id = ?',
      [userId]
    );
    const [evBookingLives] = await connection.execute(
      'DELETE FROM ev_booking_lives WHERE user_id = ?',
      [userId]
    );
    const [vehicles] = await connection.execute(
      'DELETE FROM vehicles WHERE user_id = ?',
      [userId]
    );
    await connection.execute('DELETE FROM users WHERE user_id = ?', [userId]);

    return {
      accountDeleted: true,
      ticketIds: bookings.map(booking => booking.booking_id),
      counts: {
        payments: Number(payments.affectedRows || 0),
        evBookingLifePurchases: Number(lifePurchases.affectedRows || 0),
        parking: Number(parking.affectedRows || 0),
        bookings: Number(deletedBookings.affectedRows || 0),
        evBookingLives: Number(evBookingLives.affectedRows || 0),
        vehicles: Number(vehicles.affectedRows || 0),
        users: 1
      }
    };
  });

  try {
    deletion.legacyBackupRecordsRemoved = purgeLegacyUserBackups(
      backupSnapshots,
      normalizedEmail,
      deletion.ticketIds
    );
  } catch (error) {
    error.statusCode = 500;
    error.accountDeleted = deletion.accountDeleted;
    error.publicMessage = deletion.accountDeleted
      ? 'The account and linked database history were deleted, but some local migration backup records could not be removed. Check the server logs and finish backup cleanup before considering erasure complete.'
      : 'No live account was found, and matching local migration backup records could not be fully removed. Check the server logs.';
    throw error;
  }
  delete deletion.ticketIds;
  return deletion;
}

async function createNormalizedAccountWithProfile(account, profile) {
  return transaction(async connection => {
    await lockDatabaseRecord(connection, 'accounts');
    const [existing] = await connection.execute(
      'SELECT user_email AS email FROM users WHERE user_email = ? UNION SELECT admin_email FROM admins WHERE admin_email = ?',
      [account.email, account.email]
    );
    if (existing[0]) return false;
    if (account.role === 'ADMIN') {
      await insertNormalizedAdmin(connection, profile, account);
    } else {
      const userId = await insertNormalizedUser(connection, profile, account, 'PENDING');
      await getOrCreateVehicle(
        connection,
        userId,
        profile.plate,
        profile.vehicleType || 'Sedan',
        profile.vehicleName || null,
        true,
        profile.manufacturer || null,
        profile.evEarlyBookingEnabled === true
      );
    }
    return true;
  });
}

async function closeDatabase() {
  if (useLocalDatabase) {
    await localDatabase.closeDatabase();
    return;
  }
  if (pool) await pool.end();
}

function withStorageBackend(methodName, tidbImplementation) {
  return (...args) => (useLocalDatabase
    ? localDatabase[methodName](...args)
    : tidbImplementation(...args));
}

function getStorageMode() {
  return useLocalDatabase ? 'local' : 'tidb';
}

module.exports = {
  initializeDatabase,
  closeDatabase,
  getStorageMode,
  readTickets: withStorageBackend('readTickets', readNormalizedTickets),
  saveTicket: withStorageBackend('saveTicket', saveNormalizedTicket),
  reserveBay: withStorageBackend('reserveBay', reserveNormalizedBay),
  parkTicket: withStorageBackend('parkTicket', parkNormalizedTicket),
  readSensors: withStorageBackend('readSensors', readNormalizedSensors),
  addSensors: withStorageBackend('addSensors', addNormalizedSensors),
  saveSensor: withStorageBackend('saveSensor', saveNormalizedSensor),
  deleteSensors: withStorageBackend('deleteSensors', deleteNormalizedSensors),
  readFacility: withStorageBackend('readFacility', readNormalizedFacility),
  writeFacility: withStorageBackend('writeFacility', writeNormalizedFacility),
  readLogs: withStorageBackend('readLogs', readLogs),
  appendLog: withStorageBackend('appendLog', appendLog),
  replaceLogs: withStorageBackend('replaceLogs', replaceLogs),
  readProfiles: withStorageBackend('readProfiles', readNormalizedProfiles),
  readEvBookingLives: withStorageBackend('readEvBookingLives', readEvBookingLives),
  readAdminRevenueReport: withStorageBackend('readAdminRevenueReport', readAdminRevenueReport),
  purchaseEvBookingLives: withStorageBackend('purchaseEvBookingLives', purchaseEvBookingLives),
  readAdminUsers: withStorageBackend('readAdminUsers', readAdminUsers),
  setUserApprovalStatus: withStorageBackend('setUserApprovalStatus', setUserApprovalStatus),
  deleteUserAccount: withStorageBackend('deleteUserAccount', deleteUserAccount),
  saveProfile: withStorageBackend('saveProfile', saveNormalizedProfile),
  readAccounts: withStorageBackend('readAccounts', readNormalizedAccounts),
  createAccountWithProfile: withStorageBackend('createAccountWithProfile', createNormalizedAccountWithProfile),
  readSystemSettings: withStorageBackend('readSystemSettings', readSystemSettings),
  writeSystemSettings: withStorageBackend('writeSystemSettings', writeSystemSettings)
};

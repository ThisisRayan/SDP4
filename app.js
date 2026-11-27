/**
 * ===================================================================
 * PARKING SYSTEM — CORE APPLICATION LOGIC & ROLE-BASED ACCESS CONTROL
 * Optical QR Ticketing, Actuator Simulation & Bay Telemetry
 * ===================================================================
 */

// Predefined Demo Accounts
const ACCOUNTS = {
  'admin@parking-system.test': {
    email: 'admin@parking-system.test',
    password: 'admin123',
    role: 'ADMIN',
    name: 'Facility Administrator'
  },
  'driver@parking-system.test': {
    email: 'driver@parking-system.test',
    password: 'user123',
    role: 'USER',
    name: 'Registered Driver'
  }
};
const DEMO_MANAGEMENT_EMAIL = 'parkadmin@gmail.com';
const PARKING_GRACE_PERIOD_MS = 5 * 60 * 1000;

// Global State
const state = {
  // Current Authenticated User (null when logged out)
  currentUser: null,
  userProfile: {
    fullName: '',
    phone: '',
    email: '',
    plate: '',
    vehicleType: 'Sedan',
    notes: ''
  },
  adminProfile: null,
  demoAccountsEnabled: false,

  // Parking Bays (A-01 to A-08)
  slots: [
    { id: 'A-01', type: 'Standard', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-02', type: 'Standard', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-03', type: 'EV Charge', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-04', type: 'Standard', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-05', type: 'Standard', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-06', type: 'EV Charge', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-07', type: 'Standard', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-08', type: 'Standard', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null }
  ],
  decks: [],
  facilityConfigSignature: null,
  
  // Active Ticket generated in Driver Portal
  activeTicket: null,
  driverPassLocked: false,
  
  // Historical & active sessions
  sessions: [],
  
  // Gate Subsystem
  gate: {
    isOpen: false,
    autoCloseTimer: null,
    cooldown: false
  },
  
  // Webcam scanner instance & state
  scanner: {
    instance: null,
    isScanning: false,
    lastScanKey: null,
    lastScanAt: 0,
    lastSuccessfulScanKey: null,
    lastSuccessfulScanAt: 0
  },
  slotScanner: {
    instance: null,
    isScanning: false,
    isProcessing: false
  },

  pricing: {
    hourlyRate: 2.00,
    gracePeriodMinutes: 5,
    minFare: 1.00
  },

  totalRevenue: 0.00
};

state.slots.forEach(slot => {
  slot.level = 1;
  slot.zoneName = 'Zone A';
});
state.decks = [{
  level: 1,
  zones: [{
    name: 'Zone A',
    code: 'A',
    slots: state.slots.map(({ id, type }) => ({ id, type }))
  }]
}];

// ===================================================================
// AUDIO SYNTHESIZER
// ===================================================================
const AudioFX = {
  ctx: null,

  init() {
    if (!this.ctx && (window.AudioContext || window.webkitAudioContext)) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    }
  },

  playScanSuccess() {
    try {
      this.init();
      if (!this.ctx) return;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1400, this.ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1800, this.ctx.currentTime + 0.1);
      gain.gain.setValueAtTime(0.18, this.ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + 0.12);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start();
      osc.stop(this.ctx.currentTime + 0.12);
    } catch (e) {
      console.warn("Audio error:", e);
    }
  },

  playGateChime() {
    try {
      this.init();
      if (!this.ctx) return;
      const notes = [440, 554.37, 659.25];
      notes.forEach((freq, idx) => {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, this.ctx.currentTime + idx * 0.08);
        gain.gain.setValueAtTime(0.12, this.ctx.currentTime + idx * 0.08);
        gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + idx * 0.08 + 0.18);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(this.ctx.currentTime + idx * 0.08);
        osc.stop(this.ctx.currentTime + idx * 0.08 + 0.2);
      });
    } catch (e) {
      console.warn("Audio error:", e);
    }
  }
};

// ===================================================================
// DOM ELEMENTS
// ===================================================================
const dom = {
  // Auth Elements
  authView: document.getElementById('auth-view'),
  loginForm: document.getElementById('loginForm'),
  loginEmail: document.getElementById('loginEmail'),
  loginPassword: document.getElementById('loginPassword'),
  loginErrorMsg: document.getElementById('loginErrorMsg'),
  showSignupBtn: document.getElementById('showSignupBtn'),
  showLoginBtn: document.getElementById('showLoginBtn'),
  signupForm: document.getElementById('signupForm'),
  signupName: document.getElementById('signupName'),
  signupEmail: document.getElementById('signupEmail'),
  signupPhone: document.getElementById('signupPhone'),
  signupLicenseNumber: document.getElementById('signupLicenseNumber'),
  signupNidNumber: document.getElementById('signupNidNumber'),
  signupPassword: document.getElementById('signupPassword'),
  signupFeedback: document.getElementById('signupFeedback'),
  btnFillAdmin: document.getElementById('btnFillAdmin'),
  btnFillDriver: document.getElementById('btnFillDriver'),
  demoCredentialsBox: document.getElementById('demoCredentialsBox'),

  // Header & Nav
  mainHeader: document.getElementById('mainHeader'),
  facilityRoleTag: document.getElementById('facilityRoleTag'),
  headerUserAvatar: document.getElementById('headerUserAvatar'),
  headerUserEmail: document.getElementById('headerUserEmail'),
  headerUserRole: document.getElementById('headerUserRole'),
  logoutBtn: document.getElementById('logoutBtn'),
  themeToggles: document.querySelectorAll('.theme-toggle'),
  navTabs: document.querySelectorAll('.seg-btn'),
  viewPanels: document.querySelectorAll('.sub-view'),
  adminOnlyElements: document.querySelectorAll('.admin-only, .admin-only-view'),
  driverOnlyElements: document.querySelectorAll('.driver-only, .driver-only-view'),
  ticketAdminJumpWrap: document.getElementById('ticketAdminJumpWrap'),
  refreshHistoryBtn: document.getElementById('refreshHistoryBtn'),
  driverHistoryList: document.getElementById('driverHistoryList'),
  jumpToHistoryBtn: document.getElementById('jumpToHistoryBtn'),
  emptyStateHistoryBtn: document.getElementById('emptyStateHistoryBtn'),
  navDriverMapBtn: document.getElementById('navDriverMapBtn'),
  driverParkingLotGrid: document.getElementById('driverParkingLotGrid'),
  driverDeckLevelSelect: document.getElementById('driverDeckLevelSelect'),
  userAssignedSpotBox: document.getElementById('userAssignedSpotBox'),
  userAssignedSpotText: document.getElementById('userAssignedSpotText'),
  userMapAvailCount: document.getElementById('userMapAvailCount'),
  userMapOccupiedCount: document.getElementById('userMapOccupiedCount'),

  // Driver View
  passForm: document.getElementById('passForm'),
  plateInput: document.getElementById('plateNumber'),
  driverNameInput: document.getElementById('driverName'),
  vehicleTypeSelect: document.getElementById('vehicleType'),
  generatePassBtn: document.getElementById('generatePassBtn'),
  passLockNotice: document.getElementById('passLockNotice'),
  chipBtns: document.querySelectorAll('.preset-chip'),
  ticketEmptyState: document.getElementById('ticketEmptyState'),
  digitalTicket: document.getElementById('digitalTicket'),
  ticketIdDisplay: document.getElementById('ticketIdDisplay'),
  ticketStatusBadge: document.getElementById('ticketStatusBadge'),
  ticketStatusText: document.getElementById('ticketStatusText'),
  qrcodeCanvas: document.getElementById('qrcodeCanvas'),
  ticketPlate: document.getElementById('ticketPlate'),
  ticketSlot: document.getElementById('ticketSlot'),
  ticketVehicleType: document.getElementById('ticketVehicleType'),
  ticketSessionState: document.getElementById('ticketSessionState'),
  ticketDurationLabel: document.getElementById('ticketDurationLabel'),
  ticketTimerClock: document.getElementById('ticketTimerClock'),
  ticketCurrentFare: document.getElementById('ticketCurrentFare'),
  slotScanEntry: document.getElementById('slotScanEntry'),
  openSlotScannerBtn: document.getElementById('openSlotScannerBtn'),
  slotScanPanel: document.getElementById('slotScanPanel'),
  driverSlotReader: document.getElementById('driverSlotReader'),
  slotScanFeedback: document.getElementById('slotScanFeedback'),
  startSlotScanBtn: document.getElementById('startSlotScanBtn'),
  scanSlotPhotoBtn: document.getElementById('scanSlotPhotoBtn'),
  slotQrPhotoInput: document.getElementById('slotQrPhotoInput'),
  stopSlotScanBtn: document.getElementById('stopSlotScanBtn'),
  closeSlotScannerBtn: document.getElementById('closeSlotScannerBtn'),
  slotQrDialog: document.getElementById('slotQrDialog'),
  closeSlotQrDialog: document.getElementById('closeSlotQrDialog'),
  slotQrCode: document.getElementById('slotQrCode'),
  slotQrDescription: document.getElementById('slotQrDescription'),
  slotQrInstruction: document.getElementById('slotQrInstruction'),
  slotManualCode: document.getElementById('slotManualCode'),
  slotManualForm: document.getElementById('slotManualForm'),
  slotManualInput: document.getElementById('slotManualInput'),
  submitSlotManualCodeBtn: document.getElementById('submitSlotManualCodeBtn'),
  jumpToScannerBtn: document.getElementById('jumpToScannerBtn'),

  // Driver Profile View
  profileForm: document.getElementById('profileForm'),
  profileFullName: document.getElementById('profileFullName'),
  profilePhone: document.getElementById('profilePhone'),
  profileDriverLicenseNumber: document.getElementById('profileDriverLicenseNumber'),
  profileNidNumber: document.getElementById('profileNidNumber'),
  profileEmail: document.getElementById('profileEmail'),
  profilePlate: document.getElementById('profilePlate'),
  profileVehicleType: document.getElementById('profileVehicleType'),
  profileNotes: document.getElementById('profileNotes'),
  adminProfileForm: document.getElementById('adminProfileForm'),
  adminProfileName: document.getElementById('adminProfileName'),
  adminProfileId: document.getElementById('adminProfileId'),
  adminFacilityName: document.getElementById('adminFacilityName'),
  adminFacilityLocation: document.getElementById('adminFacilityLocation'),
  adminDepartment: document.getElementById('adminDepartment'),
  adminProfilePhone: document.getElementById('adminProfilePhone'),
  adminProfileEmail: document.getElementById('adminProfileEmail'),
  adminProfileFeedback: document.getElementById('adminProfileFeedback'),
  restrictedAdminControls: document.getElementById('restrictedAdminControls'),
  enableDemoAccounts: document.getElementById('enableDemoAccounts'),
  demoAccountsFeedback: document.getElementById('demoAccountsFeedback'),
  createAdminForm: document.getElementById('createAdminForm'),
  createAdminName: document.getElementById('createAdminName'),
  createAdminEmail: document.getElementById('createAdminEmail'),
  createAdminPassword: document.getElementById('createAdminPassword'),
  createAdminFeedback: document.getElementById('createAdminFeedback'),
  profileFeedbackBox: document.getElementById('profileFeedbackBox'),
  profileFeedbackMsg: document.getElementById('profileFeedbackMsg'),
  btnJumpToPassWithAutofill: document.getElementById('btnJumpToPassWithAutofill'),
  idBadgeName: document.getElementById('idBadgeName'),
  idBadgePlate: document.getElementById('idBadgePlate'),
  idBadgeVehicleType: document.getElementById('idBadgeVehicleType'),
  idBadgePhone: document.getElementById('idBadgePhone'),
  idBadgeNotes: document.getElementById('idBadgeNotes'),

  // Gate Scanner View
  startCamBtn: document.getElementById('startCamBtn'),
  stopCamBtn: document.getElementById('stopCamBtn'),
  cameraFallback: document.getElementById('cameraFallback'),
  cameraStatusText: document.getElementById('cameraStatusText'),
  scannerReticle: document.getElementById('scannerReticle'),
  virtualScanBtn: document.getElementById('virtualScanBtn'),
  scanFeedbackBanner: document.getElementById('scanFeedbackBanner'),
  feedbackIcon: document.getElementById('feedbackIcon'),
  feedbackTitle: document.getElementById('feedbackTitle'),
  feedbackMsg: document.getElementById('feedbackMsg'),

  // Gate Actuator Simulation
  barrierArm: document.getElementById('barrierArm'),
  gateLightRed: document.getElementById('gateLightRed'),
  gateLightGreen: document.getElementById('gateLightGreen'),
  roadCarIndicator: document.getElementById('roadCarIndicator'),
  gateStateText: document.getElementById('gateStateText'),
  activeGateModeText: document.getElementById('activeGateModeText'),
  gateTimerText: document.getElementById('gateTimerText'),
  manualOpenGateBtn: document.getElementById('manualOpenGateBtn'),
  manualCloseGateBtn: document.getElementById('manualCloseGateBtn'),

  // Admin & Lot Map
  statAvailableSlots: document.getElementById('statAvailableSlots'),
  statBookedSlots: document.getElementById('statBookedSlots'),
  statParkedSlots: document.getElementById('statParkedSlots'),
  statRevenue: document.getElementById('statRevenue'),
  parkingLotGrid: document.getElementById('parkingLotGrid'),
  lotDeckLevelSelect: document.getElementById('lotDeckLevelSelect'),
  parkingOverviewSearch: document.getElementById('parkingOverviewSearch'),
  parkingLevelFeedback: document.getElementById('parkingLevelFeedback'),
  activityLedgerSearch: document.getElementById('activityLedgerSearch'),
  addDeckForm: document.getElementById('addDeckForm'),
  newDeckLevel: document.getElementById('newDeckLevel'),
  newDeckZoneName: document.getElementById('newDeckZoneName'),
  addZoneForm: document.getElementById('addZoneForm'),
  editZoneDeckLevel: document.getElementById('editZoneDeckLevel'),
  newZoneName: document.getElementById('newZoneName'),
  addSlotsForm: document.getElementById('addSlotsForm'),
  editSlotsDeckLevel: document.getElementById('editSlotsDeckLevel'),
  editSlotsZone: document.getElementById('editSlotsZone'),
  editSlotsType: document.getElementById('editSlotsType'),
  editSlotsCount: document.getElementById('editSlotsCount'),
  facilityDeckSelect: document.getElementById('facilityDeckSelect'),
  facilityZoneSelect: document.getElementById('facilityZoneSelect'),
  loadFacilityZoneBtn: document.getElementById('loadFacilityZoneBtn'),
  facilityEditFeedback: document.getElementById('facilityEditFeedback'),
  facilityLayoutSummary: document.getElementById('facilityLayoutSummary'),
  sensorHealthList: document.getElementById('sensorHealthList'),
  sensorDeckLevelSelect: document.getElementById('sensorDeckLevelSelect'),
  sensorSearchForm: document.getElementById('sensorSearchForm'),
  sensorSearchInput: document.getElementById('sensorSearchInput'),
  sensorSearchCount: document.getElementById('sensorSearchCount'),
  telemetryTerminal: document.getElementById('telemetryTerminal'),
  clearLogBtn: document.getElementById('clearLogBtn'),
  sessionTableBody: document.getElementById('sessionTableBody')
};

let qrCodeGeneratorInstance = null;
let ticketSyncInFlight = false;
let ticketSyncWarningShown = false;
let sensorSearchQuery = '';

// ===================================================================
// INITIALIZATION
// ===================================================================
document.addEventListener('DOMContentLoaded', async () => {
  setupThemeToggle();
  setupAuthEvents();
  setupNavigation();
  setupDriverPassEvents();
  setupDriverProfileEvents();
  setupDriverSlotScannerEvents();
  setupAdminProfileEvents();
  setupGateScannerEvents();
  setupAdminSensorEvents();
  setupFacilityEditorEvents();
  try {
    await loadDemoAccountSettings();
  } catch (error) {
    console.warn('Could not load demo account settings:', error);
  }
  try {
    await loadFacilityConfiguration();
    await refreshServerSensorState();
  } catch (error) {
    console.warn('Could not load facility configuration:', error);
  }
  renderParkingGrid();
  renderDriverParkingGrid();
  renderSensorHealth();
  updateStatsAndHeader();
  
  showAuthScreen();

  setInterval(masterTick, 1000);
  setInterval(syncActiveTicket, 2000);
  setInterval(syncServerSensors, 3000);
  setInterval(loadFacilityConfiguration, 5000);
  setInterval(loadServerTickets, 3000);
  setInterval(syncServerLogs, 2000);
});

function setupThemeToggle() {
  const savedTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  setTheme(savedTheme);
  dom.themeToggles.forEach(button => {
    button.addEventListener('click', () => {
      const nextTheme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      setTheme(nextTheme);
    });
  });
}

function setTheme(theme) {
  const isDark = theme === 'dark';
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  dom.themeToggles.forEach(button => {
    button.textContent = isDark ? 'White mode' : 'Dark mode';
    button.setAttribute('aria-label', `Switch to ${isDark ? 'white' : 'dark'} mode`);
    button.setAttribute('aria-pressed', String(isDark));
  });
  try {
    localStorage.setItem('parking_system_theme', isDark ? 'dark' : 'light');
  } catch (error) {
    console.warn('Could not save the color theme preference:', error);
  }
}

// ===================================================================
// AUTHENTICATION & ROLE-BASED ACCESS CONTROL
// ===================================================================
function setupAuthEvents() {
  dom.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = dom.loginEmail.value.trim().toLowerCase();
    const password = dom.loginPassword.value;
    const submitButton = dom.loginForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    dom.loginErrorMsg.classList.add('hidden');
    try {
      await authenticateUser(email, password);
    } catch (error) {
      dom.loginErrorMsg.textContent = error.message;
      dom.loginErrorMsg.classList.remove('hidden');
    } finally {
      submitButton.disabled = false;
    }
  });

  dom.showSignupBtn.addEventListener('click', () => {
    dom.loginForm.classList.add('hidden');
    dom.showSignupBtn.classList.add('hidden');
    dom.signupForm.classList.remove('hidden');
    dom.loginErrorMsg.classList.add('hidden');
  });

  dom.showLoginBtn.addEventListener('click', () => {
    dom.signupForm.classList.add('hidden');
    dom.loginForm.classList.remove('hidden');
    dom.showSignupBtn.classList.remove('hidden');
    dom.signupFeedback.classList.add('hidden');
  });

  dom.signupForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submitButton = dom.signupForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    dom.signupFeedback.classList.add('hidden');
    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: dom.signupEmail.value.trim().toLowerCase(),
          name: dom.signupName.value.trim(),
          phone: dom.signupPhone.value.trim(),
          driverLicenseNumber: dom.signupLicenseNumber.value.trim(),
          nidNumber: dom.signupNidNumber.value.trim(),
          password: dom.signupPassword.value,
          role: 'USER'
        })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not create your account.');
      await authenticateUser(dom.signupEmail.value.trim().toLowerCase(), dom.signupPassword.value);
    } catch (error) {
      dom.signupFeedback.textContent = error.message;
      dom.signupFeedback.classList.remove('hidden');
    } finally {
      submitButton.disabled = false;
    }
  });

  dom.btnFillAdmin.addEventListener('click', async () => {
    dom.loginEmail.value = 'admin@parking-system.test';
    dom.loginPassword.value = 'admin123';
    await authenticateDemoAccount('admin@parking-system.test');
  });

  dom.btnFillDriver.addEventListener('click', async () => {
    dom.loginEmail.value = 'driver@parking-system.test';
    dom.loginPassword.value = 'user123';
    await authenticateDemoAccount('driver@parking-system.test');
  });

  dom.logoutBtn.addEventListener('click', handleLogout);
}

async function authenticateUser(email, password) {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Sign in failed.');
  applyLogin(result.user);
}

async function authenticateDemoAccount(email) {
  const account = ACCOUNTS[email];
  const message = dom.loginErrorMsg;
  const button = email === 'admin@parking-system.test' ? dom.btnFillAdmin : dom.btnFillDriver;
  button.disabled = true;
  message.classList.add('hidden');
  try {
    await authenticateUser(email, account.password);
  } catch (error) {
    message.textContent = error.message;
    message.classList.remove('hidden');
  } finally {
    button.disabled = false;
  }
}

function applyLogin(user) {
  state.currentUser = user;
  const canManageAdminAccess = user.role === 'ADMIN'
    && user.email.toLowerCase() === DEMO_MANAGEMENT_EMAIL;
  dom.restrictedAdminControls.hidden = !canManageAdminAccess;

  // Hide Auth Screen, Show Main Header
  dom.authView.style.display = 'none';
  dom.mainHeader.style.display = 'block';

  // Update User Profile in Header
  dom.headerUserEmail.textContent = user.email;
  dom.headerUserRole.textContent = user.role;
  dom.headerUserAvatar.textContent = user.role === 'ADMIN' ? 'A' : 'D';
  dom.facilityRoleTag.textContent = user.role === 'ADMIN' ? 'Admin Operator Console' : 'Driver Self-Service Portal';

  const isAdmin = user.role === 'ADMIN';
  dom.mainHeader.classList.toggle('is-admin', isAdmin);
  dom.adminOnlyElements.forEach(el => el.classList.toggle('role-hidden', !isAdmin));
  dom.driverOnlyElements.forEach(el => el.classList.toggle('role-hidden', isAdmin));

  switchView(isAdmin ? 'admin-view' : 'driver-view');

  logTelemetry('SYSTEM', `Session authenticated: ${user.email} (Role: ${user.role})`);
  if (isAdmin) {
    loadAdminProfile(user);
    loadServerTickets();
    syncServerSensors();
    syncServerLogs(true);
    setDriverPassLock(false);
  } else {
    loadDriverProfile(user);
    setDriverPassLock(true, 'Checking for an active pass...');
    loadDriverActiveTicket(user);
    loadDriverHistory(user);
    loadServerTickets();
    syncServerSensors();
    renderDriverParkingGrid();
  }
}

function showAuthScreen() {
  state.currentUser = null;
  state.activeTicket = null;
  dom.mainHeader.classList.remove('is-admin');
  localStorage.removeItem('parking_system_user');

  dom.authView.style.display = 'flex';
  dom.mainHeader.style.display = 'none';
  dom.viewPanels.forEach(p => p.classList.remove('active'));
  dom.ticketEmptyState.classList.remove('hidden');
  dom.digitalTicket.classList.add('hidden');
  if (dom.ticketTimerClock) dom.ticketTimerClock.textContent = '00:00:00';
  if (dom.ticketCurrentFare) dom.ticketCurrentFare.textContent = '$0.00';
  setDriverPassLock(false);
}

async function handleLogout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
  } catch (error) {
    console.warn('Could not end server sign-in session:', error);
  }
  showAuthScreen();
  dom.loginForm.reset();
  dom.signupForm.reset();
  dom.loginForm.classList.remove('hidden');
  dom.signupForm.classList.add('hidden');
  dom.showSignupBtn.classList.remove('hidden');
  dom.signupFeedback.classList.add('hidden');
  dom.loginErrorMsg.classList.add('hidden');
  logTelemetry('SYSTEM', 'User signed out. Terminal locked.');
}

// ===================================================================
// NAVIGATION & VIEW SWITCHING
// ===================================================================
function setupNavigation() {
  dom.driverDeckLevelSelect.addEventListener('change', renderDriverParkingGrid);

  dom.navTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const targetView = tab.dataset.target;
      switchView(targetView);
      if (targetView === 'driver-history-view') loadDriverHistory(state.currentUser);
      if (targetView === 'driver-map-view') renderDriverParkingGrid();
    });
  });

  dom.refreshHistoryBtn.addEventListener('click', () => loadDriverHistory(state.currentUser));

  if (dom.jumpToHistoryBtn) {
    dom.jumpToHistoryBtn.addEventListener('click', () => {
      switchView('driver-history-view');
      loadDriverHistory(state.currentUser);
    });
  }

  if (dom.emptyStateHistoryBtn) {
    dom.emptyStateHistoryBtn.addEventListener('click', () => {
      switchView('driver-history-view');
      loadDriverHistory(state.currentUser);
    });
  }

  if (dom.jumpToScannerBtn) {
    dom.jumpToScannerBtn.addEventListener('click', () => {
      switchView('gate-view');
    });
  }
}

function switchView(viewId) {
  const targetPanel = document.getElementById(viewId);
  if (!targetPanel || !targetPanel.classList.contains('sub-view')) return;

  const requiredRole = targetPanel.classList.contains('admin-only-view')
    ? 'ADMIN'
    : targetPanel.classList.contains('driver-only-view')
      ? 'USER'
      : null;
  if (requiredRole && state.currentUser?.role !== requiredRole) return;

  dom.navTabs.forEach(t => t.classList.toggle('active', t.dataset.target === viewId));
  dom.viewPanels.forEach(p => p.classList.toggle('active', p.id === viewId));

  if (viewId === 'driver-map-view') {
    renderDriverParkingGrid();
  }
}

function getProfileStorageKey(userEmail) {
  return `parking_system_profile_${(userEmail || '').trim().toLowerCase()}`;
}

function saveLocalDriverProfile(profile) {
  const { fullName, phone, email, plate, vehicleType, notes } = profile;
  localStorage.setItem(getProfileStorageKey(email), JSON.stringify({
    fullName, phone, email, plate, vehicleType, notes
  }));
}

async function loadFacilityConfiguration(force = false) {
  const response = await fetch('/api/facility', { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load facility layout.');
  const facility = await response.json();
  const signature = JSON.stringify(facility);
  if (!force && signature === state.facilityConfigSignature) return;

  const previousSlots = new Map(state.slots.map(slot => [slot.id, slot]));
  state.decks = facility.decks || [];
  state.slots = state.decks.flatMap(deck => (deck.zones || []).flatMap(zone => (zone.slots || []).map(configuredSlot => {
    const previous = previousSlots.get(configuredSlot.id);
    return {
      ...previous,
      ...configuredSlot,
      level: deck.level,
      zoneName: zone.name,
      state: previous?.state || 'AVAILABLE',
      ticketId: previous?.ticketId || null,
      plate: previous?.plate || null,
      sensorStatus: previous?.sensorStatus || 'FUNCTIONING',
      adminClosed: previous?.adminClosed || false,
      occupiedSince: previous?.occupiedSince || null
    };
  })));
  state.facilityConfigSignature = signature;
  updateFacilityEditorControls();
  renderFacilityLayoutSummary();
  renderParkingGrid();
  renderDriverParkingGrid();
  renderSensorHealth();
  updateStatsAndHeader();
}

function updateSelectOptions(select, options, valueOf, labelOf, selectedValue) {
  const currentValue = selectedValue ?? select.value;
  select.replaceChildren();
  options.forEach(option => {
    const item = document.createElement('option');
    item.value = valueOf(option);
    item.textContent = labelOf(option);
    select.appendChild(item);
  });
  if (options.some(option => valueOf(option) === currentValue)) select.value = currentValue;
}

function updateFacilityEditorControls() {
  const levels = state.decks.map(deck => deck.level);
  updateSelectOptions(dom.editZoneDeckLevel, levels, level => String(level), level => `Deck ${level}`);
  updateSelectOptions(dom.editSlotsDeckLevel, levels, level => String(level), level => `Deck ${level}`);
  updateSelectOptions(dom.facilityDeckSelect, levels, level => String(level), level => `Deck ${level}`);
  updateSelectOptions(dom.lotDeckLevelSelect, levels, level => String(level), level => `Deck Level ${level}`);
  dom.lotDeckLevelSelect.disabled = levels.length === 0;
  updateSelectOptions(dom.driverDeckLevelSelect, levels, level => String(level), level => `Deck Level ${level}`);
  dom.driverDeckLevelSelect.disabled = levels.length === 0;
  updateSelectOptions(dom.sensorDeckLevelSelect, levels, level => String(level), level => `Deck Level ${level}`);
  if (levels.length && !levels.some(level => String(level) === dom.sensorDeckLevelSelect.value)) {
    dom.sensorDeckLevelSelect.value = String(levels[0]);
  }
  dom.sensorDeckLevelSelect.disabled = levels.length === 0;
  updateFacilityZoneOptions();
  updateFacilityManagerZones();
}

function updateFacilityZoneOptions() {
  if (!dom.editSlotsDeckLevel || !dom.editSlotsZone) return;
  const deck = state.decks.find(item => String(item.level) === dom.editSlotsDeckLevel.value);
  const zones = deck?.zones || [];
  updateSelectOptions(dom.editSlotsZone, zones, zone => zone.name, zone => zone.name);
}

function updateFacilityManagerZones() {
  if (!dom.facilityDeckSelect || !dom.facilityZoneSelect) return;
  const deck = state.decks.find(item => String(item.level) === dom.facilityDeckSelect.value);
  updateSelectOptions(dom.facilityZoneSelect, deck?.zones || [], zone => zone.code, zone => zone.name);
}

function renderFacilityLayoutSummary() {
  if (!dom.facilityLayoutSummary) return;
  dom.facilityLayoutSummary.replaceChildren();
  const deck = state.decks.find(item => String(item.level) === dom.facilityDeckSelect.value);
  const zone = deck?.zones.find(item => item.code === dom.facilityZoneSelect.value);
  if (!deck || !zone) {
    const empty = document.createElement('p');
    empty.className = 'facility-manager-empty';
    empty.textContent = 'Choose a deck and zone, then load its bays.';
    dom.facilityLayoutSummary.appendChild(empty);
    return;
  }

  const activeTickets = state.sessions.filter(ticket => ['BOOKED', 'PARKED'].includes(ticket.status));
  const activeTicketBySlot = new Map(activeTickets.map(ticket => [ticket.assignedSlot, ticket]));
  const activeInDeck = deck.zones.flatMap(item => item.slots).some(slot => activeTicketBySlot.has(slot.id));
  const activeInZone = zone.slots.some(slot => activeTicketBySlot.has(slot.id));
  const editor = document.createElement('section');
  editor.className = 'facility-selected-editor';

  const heading = document.createElement('div');
  heading.className = 'facility-selected-heading';
  const title = document.createElement('div');
  const titleText = document.createElement('h3');
  titleText.textContent = `Deck ${deck.level} · ${zone.name}`;
  const bayCount = document.createElement('p');
  bayCount.textContent = `${zone.slots.length} bays`;
  title.append(titleText, bayCount);
  const deckDelete = createFacilityActionButton('Delete deck', 'delete-deck', { level: deck.level });
  deckDelete.disabled = activeInDeck;
  deckDelete.title = activeInDeck ? 'This deck has bays assigned to active tickets.' : `Delete Deck ${deck.level}`;
  heading.append(title, deckDelete);

  const zoneControls = document.createElement('div');
  zoneControls.className = 'facility-selected-zone-controls';
  const zoneName = document.createElement('input');
  zoneName.type = 'text';
  zoneName.id = 'facilityManagedZoneName';
  zoneName.value = zone.name;
  zoneName.maxLength = 40;
  zoneName.setAttribute('aria-label', 'Selected zone name');
  const zoneSave = createFacilityActionButton('Save zone name', 'rename-zone', { level: deck.level, code: zone.code });
  const zoneDelete = createFacilityActionButton('Delete zone', 'delete-zone', { level: deck.level, code: zone.code });
  zoneDelete.disabled = activeInZone;
  zoneDelete.title = activeInZone ? 'This zone has bays assigned to active tickets.' : 'Delete this zone and its bays';
  zoneControls.append(zoneName, zoneSave, zoneDelete);

  const slotList = document.createElement('div');
  slotList.className = 'facility-slot-list';
  zone.slots.forEach(slot => {
    const activeTicket = activeTicketBySlot.get(slot.id);
    const slotRow = document.createElement('div');
    slotRow.className = 'facility-slot-editor';
    const slotId = document.createElement('code');
    slotId.textContent = slot.id;
    const typeSelect = document.createElement('select');
    typeSelect.setAttribute('aria-label', `Bay type for ${slot.id}`);
    [...dom.editSlotsType.options].forEach(option => {
      const item = document.createElement('option');
      item.value = option.value;
      item.textContent = option.textContent;
      typeSelect.appendChild(item);
    });
    typeSelect.value = slot.type;
    typeSelect.disabled = Boolean(activeTicket);
    const actions = document.createElement('div');
    actions.className = 'facility-summary-actions';
    const saveType = createFacilityActionButton('Save type', 'update-slot', { slotId: slot.id });
    const deleteSlot = createFacilityActionButton('Delete bay', 'delete-slot', {
      level: deck.level,
      code: zone.code,
      slotId: slot.id
    });
    saveType.disabled = Boolean(activeTicket);
    deleteSlot.disabled = Boolean(activeTicket);
    saveType.title = activeTicket ? `Assigned to active ticket ${activeTicket.ticketId}` : `Save type for ${slot.id}`;
    deleteSlot.title = activeTicket ? `Assigned to active ticket ${activeTicket.ticketId}` : `Delete ${slot.id}`;
    actions.append(saveType, deleteSlot);
    slotRow.append(slotId, typeSelect, actions);
    if (activeTicket) {
      const assignment = document.createElement('span');
      assignment.className = 'facility-slot-assignment';
      assignment.textContent = `Assigned · ${activeTicket.ticketId}`;
      slotRow.appendChild(assignment);
    }
    slotList.appendChild(slotRow);
  });

  if (!zone.slots.length) {
    const empty = document.createElement('p');
    empty.className = 'facility-manager-empty';
    empty.textContent = 'This zone has no bays yet. Add bays using the form above.';
    slotList.appendChild(empty);
  }
  editor.append(heading, zoneControls, slotList);
  dom.facilityLayoutSummary.appendChild(editor);
}

function createFacilityActionButton(label, action, data) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'action-btn action-secondary action-sm';
  button.dataset.facilityAction = action;
  Object.entries(data).forEach(([key, value]) => {
    button.dataset[key] = String(value);
  });
  button.textContent = label;
  return button;
}

async function submitFacilityEdit(form, endpoint, payload, successMessage) {
  if (state.currentUser?.role !== 'ADMIN') return;
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  dom.facilityEditFeedback.textContent = '';
  dom.facilityEditFeedback.className = 'facility-edit-feedback';
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not save facility changes.');
    await loadFacilityConfiguration(true);
    dom.facilityEditFeedback.textContent = successMessage;
    dom.facilityEditFeedback.classList.add('is-success');
    form.reset();
    if (form === dom.addDeckForm) {
      dom.newDeckLevel.value = Math.max(1, ...state.decks.map(deck => deck.level)) + 1;
    }
    updateFacilityEditorControls();
  } catch (error) {
    dom.facilityEditFeedback.textContent = error.message;
    dom.facilityEditFeedback.classList.add('is-error');
  } finally {
    submitButton.disabled = false;
  }
}

function setupFacilityEditorEvents() {
  dom.editSlotsDeckLevel.addEventListener('change', updateFacilityZoneOptions);
  dom.parkingOverviewSearch.addEventListener('input', () => {
    renderParkingGrid();
    renderSessionTable();
  });
  dom.activityLedgerSearch.addEventListener('input', renderSessionTable);
  dom.lotDeckLevelSelect.addEventListener('change', async () => {
    dom.parkingLevelFeedback.textContent = 'Loading selected deck...';
    dom.parkingLotGrid.replaceChildren();
    try {
      await loadFacilityConfiguration(true);
      dom.parkingLevelFeedback.textContent = '';
    } catch (error) {
      dom.parkingLevelFeedback.textContent = `Could not load the selected deck: ${error.message}`;
      console.error('Could not load selected parking deck:', error);
    }
  });
  dom.facilityDeckSelect.addEventListener('change', () => {
    updateFacilityManagerZones();
    renderFacilityLayoutSummary();
  });
  dom.facilityZoneSelect.addEventListener('change', renderFacilityLayoutSummary);
  dom.loadFacilityZoneBtn.addEventListener('click', renderFacilityLayoutSummary);
  dom.facilityLayoutSummary.addEventListener('click', event => {
    const button = event.target.closest('button[data-facility-action]');
    if (!button || state.currentUser?.role !== 'ADMIN') return;
    const action = button.dataset.facilityAction;
    const bayRow = button.closest('.facility-slot-editor');

    if (action === 'rename-zone') {
      mutateFacilityLayout(button, 'PUT', '/api/facility/zones', {
        level: Number(button.dataset.level),
        code: button.dataset.code,
        name: dom.facilityLayoutSummary.querySelector('#facilityManagedZoneName').value.trim()
      }, 'Zone name updated.');
      return;
    }
    if (action === 'update-slot') {
      mutateFacilityLayout(button, 'PUT', `/api/facility/slots/${encodeURIComponent(button.dataset.slotId)}`, {
        type: bayRow.querySelector('select').value
      }, `Bay ${button.dataset.slotId} updated.`);
      return;
    }

    const confirmation = action === 'delete-slot'
      ? `Delete bay ${button.dataset.slotId}?`
      : action === 'delete-zone'
        ? 'Delete the selected zone and all of its bays?'
        : `Delete Deck ${button.dataset.level} and all of its zones and bays?`;
    if (!window.confirm(confirmation)) return;

    if (action === 'delete-slot') {
      mutateFacilityLayout(button, 'DELETE', '/api/facility/slots', {
        level: Number(button.dataset.level),
        code: button.dataset.code,
        slotId: button.dataset.slotId
      }, `Bay ${button.dataset.slotId} deleted.`);
    } else if (action === 'delete-zone') {
      mutateFacilityLayout(button, 'DELETE', '/api/facility/zones', {
        level: Number(button.dataset.level),
        code: button.dataset.code
      }, 'Zone deleted.');
    } else if (action === 'delete-deck') {
      mutateFacilityLayout(button, 'DELETE', `/api/facility/decks/${encodeURIComponent(button.dataset.level)}`, null, `Deck ${button.dataset.level} deleted.`);
    }
  });
  dom.addDeckForm.addEventListener('submit', event => {
    event.preventDefault();
    submitFacilityEdit(dom.addDeckForm, '/api/facility/decks', {
      level: Number(dom.newDeckLevel.value),
      zoneName: dom.newDeckZoneName.value.trim()
    }, 'Deck and zone added.');
  });
  dom.addZoneForm.addEventListener('submit', event => {
    event.preventDefault();
    submitFacilityEdit(dom.addZoneForm, '/api/facility/zones', {
      level: Number(dom.editZoneDeckLevel.value),
      zoneName: dom.newZoneName.value.trim()
    }, 'Zone added.');
  });
  dom.addSlotsForm.addEventListener('submit', event => {
    event.preventDefault();
    const count = Number(dom.editSlotsCount.value);
    submitFacilityEdit(dom.addSlotsForm, '/api/facility/slots', {
      level: Number(dom.editSlotsDeckLevel.value),
      zoneName: dom.editSlotsZone.value,
      type: dom.editSlotsType.value,
      count
    }, `${count} bay${count === 1 ? '' : 's'} added.`);
  });
}

async function mutateFacilityLayout(button, method, endpoint, payload, successMessage) {
  button.disabled = true;
  dom.facilityEditFeedback.textContent = '';
  dom.facilityEditFeedback.className = 'facility-edit-feedback';
  try {
    const response = await fetch(endpoint, {
      method,
      headers: payload ? { 'Content-Type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not save facility changes.');
    await loadFacilityConfiguration(true);
    dom.facilityEditFeedback.textContent = successMessage;
    dom.facilityEditFeedback.classList.add('is-success');
  } catch (error) {
    dom.facilityEditFeedback.textContent = error.message;
    dom.facilityEditFeedback.classList.add('is-error');
  } finally {
    button.disabled = false;
  }
}

function normalizeVehicleType(vehicleType) {
  const type = String(vehicleType || '').trim().toLowerCase();
  if (type.includes('ev') || type.includes('electric')) {
    return type.includes('suv') ? 'EV SUV' : 'EV Sedan';
  }
  if (type.includes('motorcycle')) return 'Motorcycle';
  if (type.includes('suv')) return 'SUV';
  return 'Sedan';
}

async function loadDriverProfile(user) {
  const email = user?.email || state.currentUser?.email || '';
  const key = getProfileStorageKey(email);
  let storedProfile = {};
  try {
    const stored = localStorage.getItem(key);
    if (stored) storedProfile = JSON.parse(stored);
  } catch (error) {
    console.warn('Could not read the saved local driver profile:', error);
  }
  let serverProfile = {};
  try {
    const response = await fetch(`/api/profile?email=${encodeURIComponent(email)}`, { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load driver profile.');
    serverProfile = result;
  } catch (error) {
    console.warn('Could not load the driver profile from the server:', error);
  }

  const profile = {
    ...serverProfile,
    ...storedProfile,
    email,
    fullName: storedProfile.fullName || serverProfile.fullName || user?.name || '',
    phone: storedProfile.phone || serverProfile.phone || '',
    driverLicenseNumber: serverProfile.driverLicenseNumber || '',
    nidNumber: serverProfile.nidNumber || '',
    plate: storedProfile.plate || serverProfile.plate || '',
    vehicleType: storedProfile.vehicleType || serverProfile.vehicleType || 'Sedan',
    notes: storedProfile.notes || serverProfile.notes || ''
  };
  if (state.currentUser?.email !== email) return;

  state.userProfile = {
    fullName: profile.fullName,
    phone: profile.phone,
    driverLicenseNumber: profile.driverLicenseNumber,
    nidNumber: profile.nidNumber,
    email: profile.email,
    plate: profile.plate,
    vehicleType: normalizeVehicleType(profile.vehicleType),
    notes: profile.notes
  };

  saveLocalDriverProfile(state.userProfile);
  populateProfileForm(state.userProfile);
  applyProfileToPassForm(state.userProfile);
  renderDriverProfileBadge();
}

function populateProfileForm(profile) {
  if (!profile) return;
  if (dom.profileFullName) dom.profileFullName.value = profile.fullName || '';
  if (dom.profilePhone) dom.profilePhone.value = profile.phone || '';
  if (dom.profileDriverLicenseNumber) dom.profileDriverLicenseNumber.value = profile.driverLicenseNumber || '';
  if (dom.profileNidNumber) dom.profileNidNumber.value = profile.nidNumber || '';
  if (dom.profileEmail) dom.profileEmail.value = profile.email || state.currentUser?.email || '';
  if (dom.profilePlate) dom.profilePlate.value = profile.plate || '';
  if (dom.profileVehicleType) dom.profileVehicleType.value = normalizeVehicleType(profile.vehicleType);
  if (dom.profileNotes) dom.profileNotes.value = profile.notes || '';
}

function renderDriverProfileBadge() {
  const profile = state.userProfile || {};
  const name = profile.fullName || 'Driver';
  const plate = profile.plate || 'NO PLATE';
  const vehicleType = normalizeVehicleType(profile.vehicleType);
  const phone = profile.phone || 'Not provided';
  const notes = profile.notes || 'None';

  if (dom.idBadgeName) dom.idBadgeName.textContent = name;
  if (dom.idBadgePlate) dom.idBadgePlate.textContent = plate.toUpperCase();
  if (dom.idBadgeVehicleType) dom.idBadgeVehicleType.textContent = String(vehicleType).toUpperCase();
  if (dom.idBadgePhone) dom.idBadgePhone.textContent = phone;
  if (dom.idBadgeNotes) dom.idBadgeNotes.textContent = notes;
}

function applyProfileToPassForm(profile) {
  if (!profile) return;
  if (dom.driverNameInput && profile.fullName) dom.driverNameInput.value = profile.fullName;
  if (dom.plateInput && profile.plate) dom.plateInput.value = profile.plate.toUpperCase();
  if (dom.vehicleTypeSelect && profile.vehicleType) dom.vehicleTypeSelect.value = normalizeVehicleType(profile.vehicleType);
}

function setupDriverProfileEvents() {
  if (!dom.profileForm) return;

  dom.profileForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.currentUser?.role !== 'USER') return;

    const profile = {
      fullName: dom.profileFullName.value.trim(),
      phone: dom.profilePhone.value.trim(),
      driverLicenseNumber: dom.profileDriverLicenseNumber.value.trim(),
      nidNumber: dom.profileNidNumber.value.trim(),
      email: state.currentUser.email,
      plate: dom.profilePlate.value.trim(),
      vehicleType: dom.profileVehicleType.value,
      notes: dom.profileNotes.value.trim()
    };

    if (!profile.fullName || !profile.plate) {
      dom.profileFeedbackBox.classList.remove('hidden');
      dom.profileFeedbackMsg.textContent = 'Full name and primary license plate are required.';
      return;
    }

    const submitButton = dom.profileForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
      const response = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...profile, role: 'USER' })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save your profile.');

      state.userProfile = result;
      saveLocalDriverProfile(result);
      dom.profileFeedbackBox.classList.remove('hidden');
      dom.profileFeedbackMsg.textContent = 'Profile updated successfully!';
      applyProfileToPassForm(result);
      renderDriverProfileBadge();
      logTelemetry('USER_PORTAL', `Driver profile updated: ${result.fullName} / ${result.plate}`);
    } catch (error) {
      dom.profileFeedbackBox.classList.remove('hidden');
      dom.profileFeedbackMsg.textContent = error.message;
    } finally {
      submitButton.disabled = false;
    }
  });

  if (dom.btnJumpToPassWithAutofill) {
    dom.btnJumpToPassWithAutofill.addEventListener('click', () => {
      if (state.currentUser?.role !== 'USER') return;
      applyProfileToPassForm(state.userProfile);
      switchView('driver-view');
    });
  }
}

async function loadAdminProfile(user) {
  if (user?.role !== 'ADMIN') return;
  const canManageAdminAccess = user.email.toLowerCase() === DEMO_MANAGEMENT_EMAIL;
  dom.restrictedAdminControls.hidden = !canManageAdminAccess;
  if (canManageAdminAccess) {
    dom.demoAccountsFeedback.textContent = '';
    dom.demoAccountsFeedback.className = 'facility-edit-feedback';
    try {
      await loadDemoAccountSettings();
    } catch (error) {
      dom.demoAccountsFeedback.textContent = error.message;
      dom.demoAccountsFeedback.classList.add('is-error');
    }
  }
  dom.adminProfileEmail.value = user.email;
  dom.adminProfileFeedback.textContent = '';
  try {
    const response = await fetch(`/api/profile?email=${encodeURIComponent(user.email)}&role=ADMIN`, { cache: 'no-store' });
    const profile = await response.json();
    if (!response.ok) throw new Error(profile.error || 'Could not load admin profile.');
    state.adminProfile = profile;
    dom.adminProfileName.value = profile.fullName || user.name || '';
    dom.adminProfileId.value = profile.adminId || 'ADMIN-001';
    dom.adminFacilityName.value = profile.facilityName || 'Central Deck';
    dom.adminFacilityLocation.value = profile.location || '';
    dom.adminDepartment.value = profile.department || 'Parking Operations';
    dom.adminProfilePhone.value = profile.phone || '';
  } catch (error) {
    dom.adminProfileFeedback.textContent = error.message;
    dom.adminProfileFeedback.classList.add('is-error');
  }
}

function setupAdminProfileEvents() {
  if (!dom.adminProfileForm) return;
  dom.enableDemoAccounts.addEventListener('change', async () => {
    const enabled = dom.enableDemoAccounts.checked;
    dom.enableDemoAccounts.disabled = true;
    dom.demoAccountsFeedback.textContent = '';
    dom.demoAccountsFeedback.className = 'facility-edit-feedback';
    try {
      const response = await fetch('/api/settings/demo-accounts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ demoAccountsEnabled: enabled })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not update demo account settings.');
      state.demoAccountsEnabled = result.demoAccountsEnabled;
      dom.demoCredentialsBox.hidden = !state.demoAccountsEnabled;
      dom.enableDemoAccounts.checked = state.demoAccountsEnabled;
      dom.demoAccountsFeedback.textContent = state.demoAccountsEnabled
        ? 'Demo accounts are enabled.'
        : 'Demo accounts are disabled.';
      dom.demoAccountsFeedback.classList.add('is-success');
    } catch (error) {
      dom.enableDemoAccounts.checked = state.demoAccountsEnabled;
      dom.demoAccountsFeedback.textContent = error.message;
      dom.demoAccountsFeedback.classList.add('is-error');
    } finally {
      dom.enableDemoAccounts.disabled = false;
    }
  });

  dom.adminProfileForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.currentUser?.role !== 'ADMIN') return;

    const profile = {
      email: state.currentUser.email,
      role: 'ADMIN',
      fullName: dom.adminProfileName.value.trim(),
      adminId: dom.adminProfileId.value.trim(),
      facilityName: dom.adminFacilityName.value.trim(),
      location: dom.adminFacilityLocation.value.trim(),
      department: dom.adminDepartment.value.trim(),
      phone: dom.adminProfilePhone.value.trim()
    };
    if (!profile.fullName || !profile.adminId || !profile.facilityName || !profile.location) return;

    const submitButton = dom.adminProfileForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    dom.adminProfileFeedback.textContent = '';
    dom.adminProfileFeedback.className = 'facility-edit-feedback';
    try {
      const response = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save admin profile.');
      state.adminProfile = result;
      dom.adminProfileFeedback.textContent = 'Admin profile saved.';
      dom.adminProfileFeedback.classList.add('is-success');
      logTelemetry('ADMIN', `Admin profile updated: ${profile.fullName} (${profile.adminId}).`);
    } catch (error) {
      dom.adminProfileFeedback.textContent = error.message;
      dom.adminProfileFeedback.classList.add('is-error');
    } finally {
      submitButton.disabled = false;
    }
  });

  dom.createAdminForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.currentUser?.role !== 'ADMIN') return;

    const submitButton = dom.createAdminForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    dom.createAdminFeedback.textContent = '';
    dom.createAdminFeedback.className = 'facility-edit-feedback';
    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: dom.createAdminName.value.trim(),
          email: dom.createAdminEmail.value.trim().toLowerCase(),
          password: dom.createAdminPassword.value,
          role: 'ADMIN'
        })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not create administrator account.');
      dom.createAdminForm.reset();
      dom.createAdminFeedback.textContent = `Administrator account created for ${result.email}.`;
      dom.createAdminFeedback.classList.add('is-success');
    } catch (error) {
      dom.createAdminFeedback.textContent = error.message;
      dom.createAdminFeedback.classList.add('is-error');
    } finally {
      submitButton.disabled = false;
    }
  });
}

async function loadDemoAccountSettings() {
  const response = await fetch('/api/settings/demo-accounts', { cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not load demo account settings.');
  state.demoAccountsEnabled = result.demoAccountsEnabled === true;
  dom.demoCredentialsBox.hidden = !state.demoAccountsEnabled;
  dom.enableDemoAccounts.checked = state.demoAccountsEnabled;
}

// ===================================================================
// STEP 1: DRIVER PASS & QR CODE GENERATION
// ===================================================================
function setupDriverPassEvents() {
  dom.chipBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      dom.plateInput.value = btn.dataset.plate;
      dom.driverNameInput.value = btn.dataset.name;
      dom.vehicleTypeSelect.value = normalizeVehicleType(btn.dataset.type);
    });
  });

  dom.passForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.driverPassLocked || state.currentUser?.role !== 'USER') return;

    const plate = dom.plateInput.value.trim().toUpperCase();
    const driverName = dom.driverNameInput.value.trim() || 'Driver';
    const vehicleType = dom.vehicleTypeSelect.value;

    if (!plate) return;

    const existing = state.sessions.find(s => s.plate === plate && s.status !== 'CHECKED_OUT');
    if (existing) {
      state.activeTicket = existing;
      displayTicket(existing);
      return;
    }

    const ticketId = `AP-${Math.floor(10000 + Math.random() * 90000)}`;

    const newTicket = {
      ticketId,
      plate,
      driverName,
      vehicleType,
      ownerEmail: state.currentUser.email,
      createdAt: new Date().toISOString(),
      status: 'READY',
      assignedSlot: null,
      entryTime: null,
      exitTime: null,
      totalDurationSec: 0,
      totalFare: 0.00
    };

    setDriverPassLock(true, 'Issuing your pass...');
    try {
      const response = await fetch('/api/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newTicket)
      });
      const savedTicket = await response.json();
      if (!response.ok) {
        if (response.status === 409 && savedTicket.ticket) {
          Object.assign(newTicket, savedTicket.ticket);
        } else {
          throw new Error(savedTicket.error || 'Ticket registration failed.');
        }
      } else {
        Object.assign(newTicket, savedTicket);
      }
    } catch (error) {
      setDriverPassLock(false);
      alert(`Could not register the parking pass: ${error.message}`);
      return;
    }

    const localTicket = state.sessions.find(ticket => ticket.ticketId === newTicket.ticketId);
    if (localTicket) Object.assign(localTicket, newTicket);
    else state.sessions.unshift(newTicket);
    state.activeTicket = localTicket || newTicket;

    displayTicket(state.activeTicket);
    setDriverPassLock(state.activeTicket.status !== 'CHECKED_OUT', state.activeTicket);
    loadDriverHistory(state.currentUser);
    logTelemetry('USER_PORTAL', `Loaded credential: ${newTicket.ticketId} [Plate: ${plate}, Class: ${vehicleType}]`);
  });
}

async function loadDriverHistory(user) {
  if (user?.role !== 'USER') return;
  dom.driverHistoryList.setAttribute('aria-busy', 'true');

  try {
    const query = new URLSearchParams({ ownerEmail: user.email });
    const response = await fetch(`/api/tickets?${query}`, { cache: 'no-store' });
    if (!response.ok) throw new Error('History could not be loaded.');
    const tickets = await response.json();
    if (state.currentUser?.email !== user.email) return;
    renderDriverHistory(tickets);
  } catch (error) {
    dom.driverHistoryList.replaceChildren();
    const message = document.createElement('p');
    message.className = 'history-empty';
    message.textContent = 'Could not load history. Check your connection and try again.';
    dom.driverHistoryList.appendChild(message);
  } finally {
    dom.driverHistoryList.setAttribute('aria-busy', 'false');
  }
}

function formatHistoryDate(isoString) {
  if (!isoString) return '—';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '—';
  }
}

function renderDriverHistory(tickets) {
  dom.driverHistoryList.replaceChildren();
  if (!tickets || tickets.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.innerHTML = `
      <p style="font-size: 1.05rem; font-weight: 600; margin-bottom: 0.35rem; color: var(--text-high);">No parking visits recorded yet</p>
      <p style="font-size: 0.85rem;">When you issue a parking pass and check into a bay, your visit history, bay location, and payment summaries will appear here.</p>
    `;
    dom.driverHistoryList.appendChild(empty);
    return;
  }

  tickets.sort((first, second) => new Date(second.createdAt || 0) - new Date(first.createdAt || 0));
  tickets.forEach(ticket => {
    const entry = document.createElement('article');
    const statusKey = (ticket.status || 'ready').toLowerCase();
    entry.className = `history-entry status-${statusKey}-entry`;

    // Heading: Plate, Vehicle Class, Ticket ID, Status Pill
    const heading = document.createElement('div');
    heading.className = 'history-entry-heading';

    const vehicleInfo = document.createElement('div');
    vehicleInfo.className = 'history-vehicle-info';

    const plateTag = document.createElement('span');
    plateTag.className = 'history-plate-tag';
    plateTag.textContent = ticket.plate || 'NO PLATE';

    const typeTag = document.createElement('span');
    typeTag.className = 'history-vehicle-type';
    typeTag.textContent = ticket.vehicleType ? normalizeVehicleType(ticket.vehicleType) : 'Vehicle';

    const ticketIdTag = document.createElement('span');
    ticketIdTag.className = 'history-ticket-id';
    ticketIdTag.textContent = `#${ticket.ticketId}`;

    vehicleInfo.append(plateTag, typeTag, ticketIdTag);

    const statusPill = document.createElement('span');
    statusPill.className = `history-status history-status-${statusKey}`;
    statusPill.textContent = {
      READY: 'Pass Issued',
      BOOKED: 'In-Transit to Bay',
      PARKED: 'Currently Parked',
      CHECKED_OUT: 'Completed & Left'
    }[ticket.status] || ticket.status;

    heading.append(vehicleInfo, statusPill);

    // Timing and Calculations
    const entered = ticket.entryTime ? formatHistoryDate(ticket.entryTime) : 'Not Entered Yet';
    let exited = '—';
    if (ticket.status === 'CHECKED_OUT') {
      exited = ticket.exitTime ? formatHistoryDate(ticket.exitTime) : 'Completed';
    } else if (ticket.status === 'PARKED') {
      exited = '🟢 Still in Bay';
    } else if (ticket.status === 'BOOKED') {
      exited = '🟡 Driving to Bay';
    } else {
      exited = 'Awaiting Entry Gate';
    }

    const billingStartTime = ticket.billingStartTime || ticket.entryTime;
    const durationSeconds = ticket.status === 'CHECKED_OUT'
      ? Number(ticket.totalDurationSec || 0)
      : billingStartTime ? Math.max(0, Math.floor((Date.now() - new Date(billingStartTime)) / 1000)) : 0;
    const durationStr = ticket.entryTime ? formatDuration(durationSeconds) : '—';
    const fare = ticket.status === 'CHECKED_OUT'
      ? Number(ticket.totalFare || 0)
      : billingStartTime && durationSeconds > 0
        ? Math.max(state.pricing.minFare, +(durationSeconds / 3600 * state.pricing.hourlyRate).toFixed(2))
        : Number(ticket.totalFare || 0);

    // 5 Clean Structured Data Points
    const details = document.createElement('dl');
    details.className = 'history-details';

    const bayDiv = document.createElement('div');
    bayDiv.innerHTML = `<dt>Where Parked</dt><dd class="history-bay-val">${ticket.assignedSlot ? `Bay ${ticket.assignedSlot}` : 'Unassigned'}</dd>`;

    const enterDiv = document.createElement('div');
    enterDiv.innerHTML = `<dt>Parked At</dt><dd>${entered}</dd>`;

    const exitDiv = document.createElement('div');
    const exitValHtml = (ticket.status === 'PARKED') 
      ? `<span class="history-active-indicator">Still Parked</span>`
      : exited;
    exitDiv.innerHTML = `<dt>Left At</dt><dd>${exitValHtml}</dd>`;

    const durationDiv = document.createElement('div');
    durationDiv.innerHTML = `<dt>Duration</dt><dd>${durationStr}</dd>`;

    const totalDiv = document.createElement('div');
    totalDiv.innerHTML = `<dt>Total Paid</dt><dd class="history-fare-val">$${fare.toFixed(2)}</dd>`;

    details.append(bayDiv, enterDiv, exitDiv, durationDiv, totalDiv);

    entry.append(heading, details);
    dom.driverHistoryList.appendChild(entry);
  });
}

function setDriverPassLock(locked, ticketOrMessage = null) {
  state.driverPassLocked = locked;
  const controls = [dom.plateInput, dom.driverNameInput, dom.vehicleTypeSelect, dom.generatePassBtn, ...dom.chipBtns];
  controls.forEach(control => {
    if (control) control.disabled = locked;
  });

  if (!dom.passLockNotice) return;
  if (!locked) {
    dom.passLockNotice.textContent = '';
    dom.passLockNotice.classList.remove('visible');
    return;
  }

  const message = typeof ticketOrMessage === 'string'
    ? ticketOrMessage
    : `Pass ${ticketOrMessage?.ticketId || ''} is active. Complete entry and checkout before issuing another pass.`;
  dom.passLockNotice.textContent = message;
  dom.passLockNotice.classList.add('visible');
}

async function loadDriverActiveTicket(user) {
  try {
    const response = await fetch('/api/tickets', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not check for an active pass.');
    const tickets = await response.json();
    if (state.currentUser?.email !== user.email) return;

    const activeTicket = tickets
      .filter(ticket => ticket.status !== 'CHECKED_OUT')
      .filter(ticket => ticket.ownerEmail === user.email || !ticket.ownerEmail)
      .sort((first, second) => new Date(second.createdAt) - new Date(first.createdAt))[0];

    if (!activeTicket) {
      state.activeTicket = null;
      dom.ticketEmptyState.classList.remove('hidden');
      dom.digitalTicket.classList.add('hidden');
      if (dom.ticketTimerClock) dom.ticketTimerClock.textContent = '00:00:00';
      if (dom.ticketCurrentFare) dom.ticketCurrentFare.textContent = '$0.00';
      setDriverPassLock(false);
      return;
    }

    if (!activeTicket.ownerEmail) {
      activeTicket.ownerEmail = user.email;
      const claimResponse = await fetch(`/api/tickets/${encodeURIComponent(activeTicket.ticketId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerEmail: user.email })
      });
      if (!claimResponse.ok) throw new Error('Could not link the active pass to this account.');
    }

    if (state.currentUser?.email !== user.email) return;
    state.activeTicket = activeTicket;
    const localTicket = state.sessions.find(ticket => ticket.ticketId === activeTicket.ticketId);
    if (localTicket) Object.assign(localTicket, activeTicket);
    else state.sessions.unshift(activeTicket);
    displayTicket(activeTicket);
    setDriverPassLock(true, activeTicket);
  } catch (error) {
    console.warn('Could not check for active driver pass:', error);
    if (state.currentUser?.email === user.email) {
      setDriverPassLock(true, 'Could not verify your pass. Reconnect to the Parking System server and reload.');
    }
  }
}

function displayTicket(ticket) {
  dom.ticketEmptyState.classList.add('hidden');
  dom.digitalTicket.classList.remove('hidden');

  dom.ticketIdDisplay.textContent = `TICKET #${ticket.ticketId}`;
  dom.ticketPlate.textContent = ticket.plate;
  dom.ticketVehicleType.textContent = normalizeVehicleType(ticket.vehicleType);
  dom.ticketSlot.textContent = ticket.assignedSlot
    ? `Bay ${ticket.assignedSlot}`
    : ticket.status === 'BOOKED' ? 'SCAN BAY QR' : 'PENDING ENTRY SCAN';
  
  updateTicketStatusUI(ticket);
  updateTicketMeterUI(ticket);

  dom.qrcodeCanvas.innerHTML = '';
  qrCodeGeneratorInstance = new QRCode(dom.qrcodeCanvas, {
    text: ticket.ticketId,
    width: 220,
    height: 220,
    colorDark: "#0b0f19",
    colorLight: "#ffffff",
    correctLevel: QRCode.CorrectLevel.M
  });
  renderDriverParkingGrid();
}

function updateTicketStatusUI(ticket) {
  dom.ticketStatusBadge.className = 'stub-badge';
  
  if (ticket.status === 'READY') {
    dom.ticketStatusText.textContent = 'READY FOR SCAN';
    dom.ticketSessionState.textContent = 'Awaiting Gate Scan';
  } else if (ticket.status === 'BOOKED') {
    dom.ticketStatusBadge.classList.add('status-booked');
    dom.ticketStatusText.textContent = 'IN-TRANSIT';
    dom.ticketSessionState.textContent = ticket.assignedSlot
      ? `Proceed to Bay ${ticket.assignedSlot}`
      : 'Scan the QR code at your bay';
  } else if (ticket.status === 'PARKED') {
    dom.ticketStatusBadge.classList.add('status-parked');
    dom.ticketStatusText.textContent = 'VEHICLE PARKED';
    dom.ticketSessionState.textContent = `Occupying Bay ${ticket.assignedSlot}`;
  } else if (ticket.status === 'CHECKED_OUT') {
    dom.ticketStatusText.textContent = 'CHECKED OUT';
    dom.ticketSessionState.textContent = 'Session Cleared & Paid';
  }

  dom.slotScanEntry.hidden = ticket.status !== 'BOOKED' || Boolean(ticket.assignedSlot);
  updateTicketMeterUI(ticket);
}

function updateTicketMeterUI(ticket) {
  if (!dom.ticketTimerClock || !dom.ticketCurrentFare) return;
  if (!ticket || ticket.status === 'READY' || !ticket.entryTime) {
    dom.ticketDurationLabel.textContent = 'DURATION';
    dom.ticketTimerClock.textContent = '00:00:00';
    dom.ticketCurrentFare.textContent = '$0.00';
    return;
  }

  if (ticket.status === 'CHECKED_OUT') {
    dom.ticketDurationLabel.textContent = 'BILLABLE TIME';
    dom.ticketTimerClock.textContent = formatDuration(ticket.totalDurationSec || 0);
    dom.ticketCurrentFare.textContent = `$${Number(ticket.totalFare || 0).toFixed(2)}`;
    return;
  }

  const now = Date.now();
  const billingStartTime = new Date(ticket.billingStartTime || ticket.entryTime).getTime();
  if (!Number.isFinite(billingStartTime) || now < billingStartTime) {
    const graceRemaining = Number.isFinite(billingStartTime)
      ? Math.ceil((billingStartTime - now) / 1000)
      : 0;
    dom.ticketTimerClock.textContent = graceRemaining
      ? formatDuration(graceRemaining)
      : '00:00:00';
    dom.ticketDurationLabel.textContent = graceRemaining ? 'GRACE REMAINING' : 'BILLABLE TIME';
    dom.ticketCurrentFare.textContent = '$0.00';
    return;
  }

  const elapsedSec = Math.max(0, Math.floor((now - billingStartTime) / 1000));
  dom.ticketDurationLabel.textContent = 'BILLABLE TIME';
  dom.ticketTimerClock.textContent = formatDuration(elapsedSec);

  const hours = elapsedSec / 3600;
  const currentFare = Math.max(state.pricing.minFare, +(hours * state.pricing.hourlyRate).toFixed(2));
  dom.ticketCurrentFare.textContent = `$${currentFare.toFixed(2)}`;
}

function setupDriverSlotScannerEvents() {
  dom.openSlotScannerBtn.addEventListener('click', () => {
    dom.slotScanPanel.hidden = false;
    dom.slotScanFeedback.textContent = 'Start the camera and point it at the QR code displayed for your bay.';
    dom.slotScanFeedback.className = 'slot-scan-feedback';
  });
  dom.startSlotScanBtn.addEventListener('click', startDriverSlotScanner);
  dom.scanSlotPhotoBtn.addEventListener('click', () => {
    dom.slotQrPhotoInput.value = '';
    dom.slotQrPhotoInput.click();
  });
  dom.slotQrPhotoInput.addEventListener('change', scanDriverSlotPhoto);
  dom.stopSlotScanBtn.addEventListener('click', stopDriverSlotScanner);
  dom.closeSlotScannerBtn.addEventListener('click', async () => {
    await stopDriverSlotScanner();
    dom.slotScanPanel.hidden = true;
  });
  dom.closeSlotQrDialog.addEventListener('click', () => dom.slotQrDialog.close());
  dom.slotQrDialog.addEventListener('click', event => {
    if (event.target === dom.slotQrDialog) dom.slotQrDialog.close();
  });
  dom.slotManualForm.addEventListener('submit', async event => {
    event.preventDefault();
    dom.submitSlotManualCodeBtn.disabled = true;
    try {
      await handleDriverSlotQRCode(dom.slotManualInput.value);
    } finally {
      dom.submitSlotManualCodeBtn.disabled = false;
    }
  });
}

async function startDriverSlotScanner() {
  const ticket = state.activeTicket;
  if (state.currentUser?.role !== 'USER' || ticket?.status !== 'BOOKED' || ticket.assignedSlot) {
    dom.slotScanFeedback.textContent = 'There is no active ticket waiting for a bay scan.';
    return;
  }
  if (!window.Html5Qrcode) {
    dom.slotScanFeedback.textContent = 'The QR scanner did not load. Check your internet connection and reload.';
    dom.slotScanFeedback.classList.add('is-error');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
    dom.slotScanFeedback.textContent = 'Live camera scanning requires HTTPS. On this local HTTP page, use “Take photo / choose QR image” instead.';
    dom.slotScanFeedback.classList.add('is-error');
    return;
  }

  dom.startSlotScanBtn.disabled = true;
  dom.slotScanFeedback.textContent = 'Starting camera...';
  dom.slotScanFeedback.className = 'slot-scan-feedback';
  try {
    if (!state.slotScanner.instance) {
      state.slotScanner.instance = new Html5Qrcode('driverSlotReader');
    }
    const config = { fps: 12, qrbox: { width: 220, height: 220 }, aspectRatio: 1 };
    let started = false;
    try {
      const cameras = await Html5Qrcode.getCameras();
      const camera = cameras.find(item => /back|rear|environment/i.test(item.label)) || cameras[0];
      if (camera) {
        await state.slotScanner.instance.start(camera.id, config, handleDriverSlotQRCode, () => {});
        started = true;
      }
    } catch {
      // Camera enumeration is optional; try browser-selected camera constraints below.
    }

    for (const facingMode of ['environment', 'user']) {
      if (started) break;
      try {
        await state.slotScanner.instance.start({ facingMode }, config, handleDriverSlotQRCode, () => {});
        started = true;
      } catch {
        // Continue to the next supported camera constraint.
      }
    }
    if (!started) {
      await state.slotScanner.instance.start({}, config, handleDriverSlotQRCode, () => {});
    }
    state.slotScanner.isScanning = true;
    dom.slotScanFeedback.textContent = 'Camera active. Scan the QR code for the bay you parked in.';
  } catch (error) {
    dom.slotScanFeedback.textContent = `Could not start the camera: ${error.message || error}`;
    dom.slotScanFeedback.classList.add('is-error');
  } finally {
    dom.startSlotScanBtn.disabled = false;
  }
}

async function scanDriverSlotPhoto() {
  const file = dom.slotQrPhotoInput.files?.[0];
  if (!file) return;
  if (!window.jsQR && !window.Html5Qrcode) {
    dom.slotScanFeedback.textContent = 'The QR scanner did not load. Check your internet connection and reload.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }
  if (state.slotScanner.isScanning || state.slotScanner.isProcessing) {
    dom.slotScanFeedback.textContent = 'Stop the live camera scan before choosing a QR image.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }

  dom.scanSlotPhotoBtn.disabled = true;
  dom.slotScanFeedback.textContent = 'Reading the bay QR image...';
  dom.slotScanFeedback.className = 'slot-scan-feedback';
  try {
    let qrText = null;
    let decoderError = null;
    try {
      qrText = await decodeSlotQrImage(file, message => {
        dom.slotScanFeedback.textContent = message;
      });
    } catch (error) {
      decoderError = error;
    }
    if (!qrText && !window.jsQR && window.Html5Qrcode) {
      if (!state.slotScanner.instance) {
        state.slotScanner.instance = new Html5Qrcode('driverSlotReader');
      }
      try {
        qrText = await state.slotScanner.instance.scanFile(file, false);
      } catch (error) {
        decoderError = error;
      }
    }
    if (!qrText) {
      const details = `${decoderError?.message || 'No QR code was detected.'} Image type: ${file.type || 'unknown'}, size: ${Math.round(file.size / 1024)} KB`;
      throw new Error(`No QR code was detected. ${details}`);
    }
    if (state.slotScanner.instance) {
      state.slotScanner.instance.clear();
      state.slotScanner.instance = null;
    }
    await handleDriverSlotQRCode(qrText);
  } catch (error) {
    if (state.slotScanner.instance && !state.slotScanner.isScanning) {
      try {
        state.slotScanner.instance.clear();
      } catch (clearError) {
        console.warn('Could not clear the bay QR image preview:', clearError);
      }
      state.slotScanner.instance = null;
    }
    dom.slotScanFeedback.textContent = `Could not read a bay QR code from that image. Check that the QR itself is sharp and fully visible, then try again. ${error.message || error}`;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
  } finally {
    dom.scanSlotPhotoBtn.disabled = false;
  }
}

async function decodeSlotQrImage(file, onProgress = () => {}) {
  let image;
  let closeImage;
  if (typeof createImageBitmap === 'function') {
    image = await createImageBitmap(file);
    closeImage = () => image.close();
  } else {
    image = await new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const imageElement = new Image();
      imageElement.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(imageElement);
      };
      imageElement.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('The selected image format could not be opened by this browser.'));
      };
      imageElement.src = objectUrl;
    });
    closeImage = () => {};
  }

  try {
    const sourceWidth = image.width;
    const sourceHeight = image.height;
    if (!sourceWidth || !sourceHeight) throw new Error('The selected image has no readable dimensions.');

    if ('BarcodeDetector' in window) {
      try {
        const detector = new BarcodeDetector({ formats: ['qr_code'] });
        const detections = await detector.detect(image);
        if (detections[0]?.rawValue) return detections[0].rawValue;
      } catch {
        onProgress('Using the alternate QR image reader...');
      }
    }
    if (!window.jsQR) return null;

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('This browser could not process the selected image.');

    const centerSize = Math.min(sourceWidth, sourceHeight) * 0.7;
    const centerRegion = {
      x: (sourceWidth - centerSize) / 2,
      y: (sourceHeight - centerSize) / 2,
      width: centerSize,
      height: centerSize
    };
    const regions = [
      { x: 0, y: 0, width: sourceWidth, height: sourceHeight },
      centerRegion,
      {
        x: (sourceWidth - Math.min(sourceWidth, sourceHeight) * 0.5) / 2,
        y: (sourceHeight - Math.min(sourceWidth, sourceHeight) * 0.5) / 2,
        width: Math.min(sourceWidth, sourceHeight) * 0.5,
        height: Math.min(sourceWidth, sourceHeight) * 0.5
      }
    ];
    const maxDimension = 1600;
    const yieldToBrowser = () => new Promise(resolve => requestAnimationFrame(resolve));

    for (let regionIndex = 0; regionIndex < regions.length; regionIndex++) {
      const region = regions[regionIndex];
      const scale = Math.min(1, maxDimension / Math.max(region.width, region.height));
      const regionWidth = Math.max(1, Math.round(region.width * scale));
      const regionHeight = Math.max(1, Math.round(region.height * scale));
      const rotations = regionIndex === 0 ? [0] : [0, 90, 180, 270];
      for (const rotation of rotations) {
        onProgress(`Reading bay QR image (${regionIndex + 1}/${regions.length})...`);
        await yieldToBrowser();
        const swapDimensions = rotation === 90 || rotation === 270;
        const width = swapDimensions ? regionHeight : regionWidth;
        const height = swapDimensions ? regionWidth : regionHeight;
        canvas.width = width;
        canvas.height = height;
        context.save();
        if (rotation === 90) {
          context.translate(width, 0);
          context.rotate(Math.PI / 2);
        } else if (rotation === 180) {
          context.translate(width, height);
          context.rotate(Math.PI);
        } else if (rotation === 270) {
          context.translate(0, height);
          context.rotate(-Math.PI / 2);
        }
        context.drawImage(image, region.x, region.y, region.width, region.height, 0, 0, regionWidth, regionHeight);
        context.restore();

        const pixels = context.getImageData(0, 0, width, height);
        const result = window.jsQR(pixels.data, width, height, { inversionAttempts: 'dontInvert' });
        if (result?.data) return result.data;
      }
    }
    return null;
  } finally {
    closeImage();
  }
}

async function stopDriverSlotScanner() {
  const scanner = state.slotScanner;
  if (!scanner.instance || !scanner.isScanning) return;
  try {
    await scanner.instance.stop();
    scanner.isScanning = false;
  } catch (error) {
    console.warn('Could not stop the driver bay scanner:', error);
    dom.slotScanFeedback.textContent = `Could not stop the camera: ${error.message || error}`;
    dom.slotScanFeedback.classList.add('is-error');
  }
}

async function handleDriverSlotQRCode(qrRawText) {
  const scanner = state.slotScanner;
  if (scanner.isProcessing) {
    dom.slotScanFeedback.textContent = 'A bay code is already being processed. Please wait.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }
  scanner.isProcessing = true;
  await stopDriverSlotScanner();

  let slotQr;
  const rawCode = String(qrRawText || '').trim().toUpperCase();
  try {
    if (rawCode.startsWith('{')) {
      slotQr = JSON.parse(qrRawText);
    } else {
      const manualCode = rawCode.match(/^BAY-(\d+)-([A-Z0-9-]{1,24})$/);
      const compactQr = rawCode.match(/^P\|(\d+)\|([A-Z0-9-]{1,24})$/);
      const codeParts = manualCode || compactQr;
      if (codeParts) {
        slotQr = {
          type: 'parking-slot',
          level: Number(codeParts[1]),
          slotId: codeParts[2]
        };
      }
    }
  } catch {
    slotQr = null;
  }
  if (slotQr?.type !== 'parking-slot' || typeof slotQr.slotId !== 'string') {
    dom.slotScanFeedback.textContent = 'That QR or manual code is not a recognized parking bay identifier.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    scanner.isProcessing = false;
    return;
  }

  const ticket = state.activeTicket;
  if (!ticket || ticket.status !== 'BOOKED' || ticket.assignedSlot) {
    dom.slotScanFeedback.textContent = 'There is no active ticket waiting for a bay scan.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    scanner.isProcessing = false;
    return;
  }

  try {
    const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/park`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotId: slotQr.slotId, level: slotQr.level })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not assign this bay.');

    Object.assign(ticket, result);
    const localTicket = state.sessions.find(item => item.ticketId === ticket.ticketId);
    if (localTicket) Object.assign(localTicket, result);
    const slot = state.slots.find(item => item.id === result.assignedSlot);
    if (slot) {
      slot.state = 'PARKED';
      slot.ticketId = result.ticketId;
      slot.plate = result.plate;
      slot.occupiedSince = result.parkedAt;
    }
    displayTicket(ticket);
    renderParkingGrid();
    renderSessionTable();
    updateStatsAndHeader();
    dom.slotScanFeedback.textContent = `Bay ${result.assignedSlot} confirmed. Your vehicle is now assigned to this spot.`;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-success';
    logTelemetry('DRIVER', `Ticket ${ticket.ticketId} confirmed parking at Bay ${result.assignedSlot}.`);
    loadDriverHistory(state.currentUser);
  } catch (error) {
    dom.slotScanFeedback.textContent = error.message;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
  } finally {
    scanner.isProcessing = false;
  }
}

function showSlotQRCode(slot) {
  dom.slotQrCode.replaceChildren();
  dom.slotQrDescription.textContent = `Deck ${slot.level}, Bay ${slot.id}`;
  dom.slotManualCode.textContent = `BAY-${slot.level}-${slot.id}`;
  if (typeof QRCode === 'undefined') {
    logTelemetry('WARN', 'Could not display the bay QR code because the QR library did not load.');
    dom.slotQrInstruction.textContent = 'The QR code could not be generated. Check your connection and reload the page.';
    dom.slotQrDialog.showModal();
    return;
  }
  dom.slotQrInstruction.textContent = 'Scan this code from the driver app after parking in this bay.';
  new QRCode(dom.slotQrCode, {
    text: `P|${slot.level}|${slot.id}`,
    width: 220,
    height: 220,
    colorDark: '#111a16',
    colorLight: '#ffffff',
    correctLevel: QRCode.CorrectLevel.L
  });
  dom.slotQrDialog.showModal();
}

// ===================================================================
// STEP 2: GATE TERMINAL, WEBCAM SCANNER & BOOM BARRIER GATE
// ===================================================================
function setupGateScannerEvents() {
  dom.startCamBtn.addEventListener('click', startWebcamScanner);
  dom.stopCamBtn.addEventListener('click', stopWebcamScanner);

  dom.virtualScanBtn.addEventListener('click', async () => {
    let ticket = state.activeTicket;
    if (!ticket) {
      try {
        const response = await fetch('/api/tickets', { cache: 'no-store' });
        if (!response.ok) throw new Error('Could not reach the ticket service.');
        const tickets = await response.json();
        ticket = tickets.find(item => item.status === 'READY')
          || tickets.find(item => ['BOOKED', 'PARKED'].includes(item.status));
      } catch (error) {
        showScanFeedback('error', 'Ticket service unavailable', error.message);
        return;
      }
    }
    if (!ticket) {
      showScanFeedback('error', 'No Pass Ready', 'Create a pass on a device connected to this Parking System server first.');
      return;
    }
    handleScannedQRCode(ticket.ticketId);
  });

  dom.manualOpenGateBtn.addEventListener('click', () => triggerBarrierGate(true, 'Manual Operator Override'));
  dom.manualCloseGateBtn.addEventListener('click', () => triggerBarrierGate(false, 'Manual Operator Override'));
}

async function startWebcamScanner() {
  const config = {
    fps: 15,
    qrbox: { width: 220, height: 220 },
    aspectRatio: 1.777778
  };
  const onScanSuccess = decodedText => handleScannedQRCode(decodedText);

  try {
    AudioFX.init();
    if (!window.isSecureContext) {
      const error = new Error('Camera access requires HTTPS or localhost.');
      error.name = 'InsecureContextError';
      throw error;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      const error = new Error('Camera access is unavailable in this browser context.');
      error.name = 'CameraApiUnavailableError';
      throw error;
    }

    if (!state.scanner.instance) {
      state.scanner.instance = new Html5Qrcode("reader");
    }

    dom.cameraFallback.style.display = 'none';

    let started = false;
    let lastError = null;

    // Strategy 1: Enumerate cameras and start with the best device ID (PC webcam or mobile rear camera)
    try {
      const cameras = await Html5Qrcode.getCameras();
      if (cameras && cameras.length > 0) {
        const preferredCamera = cameras.find(camera => /back|rear|environment/i.test(camera.label)) || cameras[0];
        await state.scanner.instance.start(preferredCamera.id, config, onScanSuccess, () => {});
        started = true;
      }
    } catch (e) {
      lastError = e;
      console.warn('Strategy 1 (getCameras by device ID) failed, trying facingMode fallback:', e);
    }

    // Strategy 2: If device enumeration wasn't available or failed, try facingMode: "user" (primary laptop/PC webcam)
    if (!started) {
      try {
        await state.scanner.instance.start({ facingMode: "user" }, config, onScanSuccess, () => {});
        started = true;
      } catch (e) {
        lastError = e;
        console.warn('Strategy 2 (facingMode user) failed, trying facingMode environment:', e);
      }
    }

    // Strategy 3: Try facingMode: "environment" (rear mobile camera)
    if (!started) {
      try {
        await state.scanner.instance.start({ facingMode: "environment" }, config, onScanSuccess, () => {});
        started = true;
      } catch (e) {
        lastError = e;
        console.warn('Strategy 3 (facingMode environment) failed, trying default constraints:', e);
      }
    }

    // Strategy 4: Fallback to generic unconstrained video
    if (!started) {
      try {
        await state.scanner.instance.start({}, config, onScanSuccess, () => {});
        started = true;
      } catch (e) {
        lastError = e;
        throw lastError;
      }
    }

    const autofocusEnabled = await optimizeScannerCamera();
    state.scanner.isScanning = true;
    dom.stopCamBtn.textContent = 'Turn off camera';
    showScanFeedback(
      'info',
      'Optical Feed Live',
      autofocusEnabled
        ? 'Autofocus is on. Keep the QR centered and steady.'
        : 'Hold the QR code steady in good lighting within the frame to scan.'
    );
    logTelemetry('OPTICAL_CAM', `Webcam online; continuous autofocus ${autofocusEnabled ? 'enabled' : 'unavailable'}.`);
  } catch (err) {
    console.error('Camera access failed:', err);
    const message = getCameraErrorMessage(err);
    if (err.name === 'InsecureContextError') {
      const port = location.port ? `:${location.port}` : '';
      const localUrl = `http://localhost${port}`;
      dom.cameraStatusText.innerHTML = `
        <span style="display:block; margin-bottom: 0.35rem; color: #f87171; font-weight:600;">Camera Requires Secure Context</span>
        <span style="display:block; font-size:0.8rem; margin-bottom: 0.5rem; color: var(--text-muted); max-width: 320px; line-height: 1.35;">
          Chrome blocks hardware cameras on plain IP addresses (<code>${location.hostname}</code>).
        </span>
        <a href="${localUrl}" class="action-btn action-primary action-sm" style="display:inline-flex; align-items:center; gap:6px; text-decoration:none; margin-bottom:0.4rem; padding: 0.45rem 1rem;">
          <span>Open on http://localhost${port}</span>
        </a>
        <span style="display:block; font-size:0.75rem; color: var(--text-muted); margin-top:0.35rem; max-width: 300px;">
          For phone testing, enable <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>
        </span>
      `;
    } else {
      dom.cameraStatusText.textContent = message;
    }
    dom.cameraFallback.style.display = 'flex';
    showScanFeedback('error', 'Camera unavailable', message);
    logTelemetry('WARN', `Camera feed exception: ${err.message || err}`);
  }
}

async function optimizeScannerCamera() {
  const video = document.querySelector('#reader video');
  const track = video?.srcObject?.getVideoTracks()[0];
  if (!track) return false;

  try {
    await track.applyConstraints({
      width: { ideal: 1280 },
      height: { ideal: 720 }
    });
  } catch (error) {
    console.info('Camera kept its default resolution:', error);
  }

  const focusModes = track.getCapabilities?.().focusMode || [];
  if (!focusModes.includes('continuous')) return false;

  try {
    await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    return true;
  } catch (error) {
    console.info('Continuous autofocus is unavailable:', error);
    return false;
  }
}

function getCameraErrorMessage(error) {
  const errStr = typeof error === 'string' ? error : (error?.message || error?.name || String(error));
  const errName = error?.name || '';

  if (errName === 'InsecureContextError' || /insecure|https/i.test(errStr)) {
    const port = location.port ? `:${location.port}` : '';
    return `Camera access needs HTTPS. On this computer, open http://localhost${port}.`;
  }

  if (errName === 'CameraApiUnavailableError' || /navigator\.mediaDevices/i.test(errStr)) {
    return 'This browser does not provide camera access. Open the site in a full browser window and try again.';
  }

  if (['NotAllowedError', 'PermissionDeniedError'].includes(errName) || /permission|denied|not allowed/i.test(errStr)) {
    return 'Camera permission was blocked. In Chrome, click the tune/padlock icon next to http://localhost:3000 in the address bar to set Camera to "Allow", then refresh.';
  }

  if (['NotFoundError', 'DevicesNotFoundError'].includes(errName) || /no camera|not found|device not found|no device/i.test(errStr)) {
    return 'No camera was found on this computer. Check your webcam or use "Simulate Scan Active Pass".';
  }

  if (['NotReadableError', 'TrackStartError'].includes(errName) || /in use|not readable|starting video input failed/i.test(errStr)) {
    return 'The webcam is currently in use by another app (Zoom, Teams, etc.). Close it and try again.';
  }

  if (['OverconstrainedError'].includes(errName) || /constraint/i.test(errStr)) {
    return 'The webcam does not support the requested resolution or orientation.';
  }

  return `Could not start the camera: ${errStr || 'Check camera access and try again.'}`;
}

async function stopWebcamScanner() {
  if (state.scanner.instance && state.scanner.isScanning) {
    try {
      await state.scanner.instance.stop();
      state.scanner.isScanning = false;
      dom.cameraFallback.style.display = 'flex';
      dom.cameraStatusText.textContent = 'Camera is off';
      showScanFeedback('info', 'Optical Feed Paused', 'Turn the camera back on or use Simulate Scan Active Pass.');
      logTelemetry('OPTICAL_CAM', 'Webcam optical stream suspended.');
    } catch (e) {
      console.warn(e);
    }
  }
}

async function updateRemoteTicket(ticket) {
  const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ticket)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Ticket update failed.');
  return result;
}

function getGateDirection(ticketStatus) {
  if (ticketStatus === 'READY') return 'entry';
  if (['BOOKED', 'PARKED', 'CHECKED_OUT'].includes(ticketStatus)) return 'exit';
  return null;
}

async function handleScannedQRCode(qrRawText) {
  let ticketId = null;
  let plate = null;

  try {
    if (qrRawText.trim().startsWith('{')) {
      const data = JSON.parse(qrRawText);
      ticketId = data.ticketId;
      plate = data.plate;
    } else if (qrRawText.includes('AP-')) {
      const match = qrRawText.match(/AP-\d+/);
      ticketId = match ? match[0] : null;
    }
  } catch (e) {
    console.warn('QR parse fallback', e);
  }

  if (!ticketId) {
    showScanFeedback('error', 'Invalid Credential', 'Unrecognized optical barcode signature.');
    logTelemetry('WARN', `Unrecognized credential scan: ${qrRawText.substring(0, 24)}...`);
    return;
  }

  const now = Date.now();
  if (state.scanner.lastSuccessfulScanKey === ticketId && now - state.scanner.lastSuccessfulScanAt < 8000) return;
  if (state.scanner.lastScanKey === ticketId && now - state.scanner.lastScanAt < 1800) return;
  state.scanner.lastScanKey = ticketId;
  state.scanner.lastScanAt = now;

  let ticket;
  try {
    const response = await fetch(`/api/tickets/${encodeURIComponent(ticketId)}`, { cache: 'no-store' });
    if (response.status === 404) {
      showScanFeedback('error', 'Ticket Not Found', 'This pass is not registered on this Parking System server. Create it from a device connected to the same server.');
      return;
    }
    if (!response.ok) throw new Error('Could not reach the ticket service.');
    ticket = await response.json();
    const localTicket = state.sessions.find(item => item.ticketId === ticketId);
    if (localTicket) Object.assign(localTicket, ticket);
    else state.sessions.unshift(ticket);
    if (state.activeTicket?.ticketId === ticketId) Object.assign(state.activeTicket, ticket);
  } catch (error) {
    showScanFeedback('error', 'Ticket Lookup Failed', error.message);
    return;
  }

  const direction = getGateDirection(ticket.status);
  if (!direction) {
    showScanFeedback('error', 'Invalid Ticket Status', `Ticket ${ticket.ticketId} is not ready for entry or exit.`);
    return;
  }

  AudioFX.playScanSuccess();
  dom.activeGateModeText.textContent = direction === 'entry' ? 'AUTO · ENTRY' : 'AUTO · EXIT';

  if (direction === 'entry') {
    if (await processEntryScan(ticket)) {
      state.scanner.lastSuccessfulScanKey = ticketId;
      state.scanner.lastSuccessfulScanAt = Date.now();
    }
  } else {
    if (await processExitScan(ticket)) {
      state.scanner.lastSuccessfulScanKey = ticketId;
      state.scanner.lastSuccessfulScanAt = Date.now();
    }
  }
}

async function processEntryScan(ticket) {
  if (ticket.status !== 'READY') {
    showScanFeedback('error', 'Vehicle Already Admitted', `Vehicle ${ticket.plate} is currently checked in (Bay: ${ticket.assignedSlot}).`);
    return false;
  }

  try {
    await refreshServerSensorState();
  } catch (error) {
    showScanFeedback('error', 'Sensor Status Unavailable', 'Could not verify bay sensors. Entry was not accepted.');
    logTelemetry('WARN', `Entry blocked because sensor state could not be loaded: ${error.message}`);
    return false;
  }
  const availableSlots = state.slots.filter(isBayAvailable);
  const compatibleSlots = availableSlots.filter(slot => getSlotCompatibilityRank(slot, ticket.vehicleType) !== null);
  if (!compatibleSlots.length) {
    const message = availableSlots.length
      ? `There are no available bays compatible with ${normalizeVehicleType(ticket.vehicleType)}.`
      : 'Every bay is occupied, closed, or has a non-functioning sensor.';
    showScanFeedback('error', availableSlots.length ? 'No Compatible Bays' : 'No Bays Available', message);
    logTelemetry('WARN', `Admission denied for ${ticket.plate}: ${message}`);
    return false;
  }

  const entryTime = new Date();
  const graceExpiryTime = new Date(entryTime.getTime() + PARKING_GRACE_PERIOD_MS);
  const updatedTicket = {
    ...ticket,
    assignedSlot: null,
    status: 'BOOKED',
    entryTime: entryTime.toISOString(),
    graceExpiryTime: graceExpiryTime.toISOString(),
    billingStartTime: graceExpiryTime.toISOString()
  };
  try {
    Object.assign(ticket, await updateRemoteTicket(updatedTicket));
  } catch (error) {
    showScanFeedback('error', 'Entry Not Saved', `The ticket server could not confirm entry. ${error.message}`);
    return false;
  }

  updateTicketStatusUI(ticket);
  dom.ticketSlot.textContent = 'SCAN BAY QR';
  renderParkingGrid();
  renderSessionTable();
  updateStatsAndHeader();

  showScanFeedback(
    'success',
    'Access Granted · Choose Your Bay',
    `Welcome ${ticket.plate}! Park in an available compatible bay and scan its QR code within 5 minutes.`
  );

  logTelemetry('GATE_ENTRY', `Validated ${ticket.ticketId}. Five-minute bay scan grace started. Barrier Arm Raised.`);
  triggerBarrierGate(true, `Entry: ${ticket.plate}`);
  return true;
}

async function processExitScan(ticket) {
  if (ticket.status === 'READY') {
    showScanFeedback('error', 'No Check-In Recorded', `Vehicle ${ticket.plate} has no active entry record.`);
    return false;
  }

  if (ticket.status === 'CHECKED_OUT') {
    showScanFeedback('error', 'Credential Expired', `Ticket ${ticket.ticketId} was previously discharged.`);
    return false;
  }

  const exitTime = new Date().toISOString();
  const billingStartTime = ticket.billingStartTime || ticket.entryTime;
  const durationSec = billingStartTime
    ? Math.max(0, Math.floor((new Date(exitTime) - new Date(billingStartTime)) / 1000))
    : 0;
  
  const hours = durationSec / 3600;
  const fare = durationSec > 0
    ? Math.max(state.pricing.minFare, +(hours * state.pricing.hourlyRate).toFixed(2))
    : 0;
  try {
    Object.assign(ticket, await updateRemoteTicket({
      ...ticket,
      exitTime,
      status: 'CHECKED_OUT',
      totalDurationSec: durationSec,
      totalFare: fare
    }));
  } catch (error) {
    showScanFeedback('error', 'Exit Not Saved', `The ticket server could not confirm exit. ${error.message}`);
    return false;
  }

  state.totalRevenue += fare;

  if (ticket.assignedSlot) {
    const slot = state.slots.find(s => s.id === ticket.assignedSlot);
    if (slot) {
      slot.state = isBayAvailableAfterRelease(slot) ? 'AVAILABLE' : 'OUT_OF_SERVICE';
      slot.ticketId = null;
      slot.plate = null;
      slot.occupiedSince = null;
    }
  }

  updateTicketStatusUI(ticket);
  renderParkingGrid();
  renderSessionTable();
  updateStatsAndHeader();

  showScanFeedback(
    'success',
    `Discharge Complete • Amount: $${fare.toFixed(2)}`,
    `Vehicle ${ticket.plate} cleared. Total time: ${formatDuration(durationSec)}. Have a safe trip.`
  );

  logTelemetry('GATE_EXIT', `Discharged ${ticket.ticketId} [${ticket.plate}]. Paid: $${fare.toFixed(2)}. Bay ${ticket.assignedSlot} cleared.`);
  triggerBarrierGate(true, `Exit: ${ticket.plate}`);
  return true;
}

function triggerBarrierGate(open, reason = '') {
  if (open) {
    state.gate.isOpen = true;
    AudioFX.playGateChime();

    dom.barrierArm.classList.add('open');
    dom.gateLightRed.classList.remove('active');
    dom.gateLightGreen.classList.add('active');

    dom.gateStateText.textContent = '90° (OPEN)';
    dom.gateStateText.className = 'tn-value state-open';

    dom.roadCarIndicator.classList.remove('drive-through');
    void dom.roadCarIndicator.offsetWidth;
    dom.roadCarIndicator.classList.add('drive-through');

    let countdown = 4;
    dom.gateTimerText.textContent = `Descent in ${countdown}s`;
    
    if (state.gate.autoCloseTimer) clearInterval(state.gate.autoCloseTimer);
    state.gate.autoCloseTimer = setInterval(() => {
      countdown--;
      if (countdown > 0) {
        dom.gateTimerText.textContent = `Descent in ${countdown}s`;
      } else {
        clearInterval(state.gate.autoCloseTimer);
        triggerBarrierGate(false, 'Auto-close safety timeout');
      }
    }, 1000);

  } else {
    state.gate.isOpen = false;
    if (state.gate.autoCloseTimer) clearInterval(state.gate.autoCloseTimer);

    dom.barrierArm.classList.remove('open');
    dom.gateLightRed.classList.add('active');
    dom.gateLightGreen.classList.remove('active');

    dom.gateStateText.textContent = '0° (CLOSED)';
    dom.gateStateText.className = 'tn-value state-closed';
    dom.gateTimerText.textContent = 'STANDBY';

    logTelemetry('SERVO', 'Barrier arm lowered to 0°. Ground loop clear.');
  }
}

function showScanFeedback(type, title, message) {
  dom.scanFeedbackBanner.className = `detection-notice ${type}`;
  dom.feedbackTitle.textContent = title;
  dom.feedbackMsg.textContent = message;
}

// ===================================================================
// STEP 3: PARKING LOT ARCHITECTURAL MAP & SENSOR BENCH
// ===================================================================
function getSlotVehicleDisplay(slot) {
  const ticket = state.sessions.find(item => item.ticketId === slot.ticketId)
    || (state.activeTicket?.ticketId === slot.ticketId ? state.activeTicket : null);
  const vehicleType = normalizeVehicleType(ticket?.vehicleType);
  const suvClass = vehicleType.includes('SUV') ? ' vehicle-type-label-suv' : '';
  return `<span class="vehicle-type-label${suvClass}">${vehicleType.toUpperCase()}</span>`;
}

function renderFacilityDecks(container, isDriver, activeStatus = null, assignedSlotId = null, selectedLevel = null, searchQuery = '') {
  if (!container) return;
  container.replaceChildren();
  const slotsById = new Map(state.slots.map(slot => [slot.id, slot]));
  const query = searchQuery.trim().toLowerCase();

  const decksToRender = selectedLevel === null
    ? state.decks
    : state.decks.filter(deck => String(deck.level) === String(selectedLevel));
  decksToRender.forEach(deck => {
    let matchingBayCount = 0;
    const deckChassis = document.createElement('section');
    deckChassis.className = `garage-deck-chassis${isDriver ? ' user-map-chassis' : ''}`;

    if (!isDriver) {
      const deckHeader = document.createElement('div');
      deckHeader.className = 'garage-header-row deck-level-header';
      const deckTitle = document.createElement('div');
      deckTitle.innerHTML = `<span class="kicker">Deck Level ${deck.level}</span><h2>Parking Bays</h2>`;
      deckHeader.appendChild(deckTitle);
      deckChassis.appendChild(deckHeader);
    }

    const aisle = document.createElement('div');
    aisle.className = 'deck-aisle-marking';
    aisle.textContent = '◀ ONE WAY DRIVING AISLE — SPEED LIMIT 5 MPH ▶';
    deckChassis.appendChild(aisle);

    (deck.zones || []).forEach(zone => {
      const visibleSlots = zone.slots.filter(configuredSlot => {
        const slot = slotsById.get(configuredSlot.id);
        if (!slot) return false;
        if (!query || isDriver) return true;
        const ticket = state.sessions.find(item => item.ticketId === slot.ticketId);
        const bayStatus = slot.state === 'OUT_OF_SERVICE'
          ? slot.adminClosed ? 'closed admin hold maintenance' : 'closed out of service'
          : slot.state === 'AVAILABLE' ? 'available open'
            : slot.state === 'BOOKED' ? 'booked reserved in transit'
              : 'parked occupied';
        const searchable = [
          deck.level, zone.name, slot.id, slot.type, slot.state, bayStatus,
          slot.plate, slot.sensorStatus, slot.adminClosed ? 'admin closed' : '',
          ticket?.ticketId, ticket?.plate, ticket?.driverName, ticket?.ownerEmail, ticket?.vehicleType
        ].filter(Boolean).join(' ').toLowerCase();
        return searchable.includes(query);
      });
      if (query && !visibleSlots.length) return;
      matchingBayCount += visibleSlots.length;

      const zoneSection = document.createElement('section');
      zoneSection.className = 'deck-zone-section';
      const zoneHeader = document.createElement('div');
      zoneHeader.className = 'deck-zone-header';
      const zoneName = document.createElement('h3');
      zoneName.textContent = zone.name;
      const zoneCount = document.createElement('span');
      zoneCount.textContent = query
        ? `${visibleSlots.length} of ${zone.slots.length} bays`
        : `${zone.slots.length} bays`;
      zoneHeader.append(zoneName, zoneCount);
      zoneSection.appendChild(zoneHeader);

      const bayGrid = document.createElement('div');
      bayGrid.className = `bay-grid-matrix${isDriver ? ' user-bay-grid' : ''}`;
      visibleSlots.forEach(configuredSlot => {
        const slot = slotsById.get(configuredSlot.id);
        if (slot) bayGrid.appendChild(createBayElement(slot, isDriver, activeStatus, assignedSlotId));
      });
      if (!zone.slots.length) {
        const empty = document.createElement('p');
        empty.className = 'facility-zone-empty';
        empty.textContent = 'No bays in this zone yet.';
        zoneSection.appendChild(empty);
      }
      zoneSection.appendChild(bayGrid);
      deckChassis.appendChild(zoneSection);
    });
    if (query && matchingBayCount === 0) {
      const empty = document.createElement('p');
      empty.className = 'parking-search-empty';
      empty.textContent = 'No parking bays match this search on the selected deck.';
      deckChassis.appendChild(empty);
    }
    container.appendChild(deckChassis);
  });

  if (!decksToRender.length && (query || isDriver)) {
    const empty = document.createElement('p');
    empty.className = 'parking-search-empty';
    empty.textContent = isDriver && !state.decks.length
      ? 'No parking decks are currently available.'
      : 'The selected deck is no longer available.';
    container.appendChild(empty);
  }
}

function createBayElement(slot, isDriver, activeStatus, assignedSlotId) {
  const isMySpot = Boolean(isDriver && assignedSlotId && slot.id === assignedSlotId);
  const slotEl = document.createElement('div');
  const stateClass = `state-${slot.state.toLowerCase().replaceAll('_', '-')}`;
  const sensorClass = slot.sensorStatus === 'FUNCTIONING' ? 'sensor-functioning' : 'sensor-fault';
  slotEl.className = `bay-cell${isDriver ? ' user-bay-cell' : ''} ${stateClass} ${sensorClass}${slot.adminClosed ? ' admin-closed' : ''}${isMySpot ? ' my-assigned-bay' : ''}`;
  slotEl.dataset.slotId = slot.id;

  let icon = '🅿️';
  let plateDisplay = 'STALL EMPTY';
  let subText = 'Available';
  let bayLabel = 'Open';

  if (isMySpot || slot.state === 'BOOKED' || slot.state === 'PARKED') {
    icon = getSlotVehicleDisplay(slot);
    plateDisplay = isDriver
      ? isMySpot ? 'YOUR ASSIGNED SPOT' : slot.state === 'BOOKED' ? 'IN-TRANSIT' : 'OCCUPIED'
      : slot.plate || (slot.state === 'BOOKED' ? 'IN-TRANSIT' : 'OCCUPIED');
    subText = isMySpot ? activeStatus === 'PARKED' ? 'Parked' : 'Drive in' : slot.state === 'BOOKED' ? 'In-transit' : 'Occupied';
    bayLabel = slot.state === 'BOOKED' ? 'Reserved' : 'Occupied';
  } else if (slot.state === 'OUT_OF_SERVICE') {
    icon = '⚠️';
    plateDisplay = slot.sensorStatus !== 'FUNCTIONING' ? 'SENSOR OFFLINE' : 'CLOSED BY ADMIN';
    subText = 'Closed';
    bayLabel = 'Closed';
  }

  const eligibilityLabel = slot.type === 'EV Charge'
    ? 'EV SUV/SEDAN'
    : slot.type === 'Motorcycle'
      ? 'MOTORCYCLE'
      : 'SUV/SEDAN';
  const eligibilityClass = `bay-eligibility-tag${slot.type === 'EV Charge' ? ' bay-eligibility-tag-ev' : ''}`;
  const vehicleTypeLabelClass = icon.includes('vehicle-type-label') ? ' has-vehicle-type-label' : '';
  const sensorLabel = slot.sensorStatus === 'FUNCTIONING' ? 'Sensor OK' : 'Sensor fault';
  const mySpotBadge = isMySpot ? '<span class="user-my-spot-badge">★ YOUR SPOT</span>' : '';

  slotEl.innerHTML = `
    <div class="overhead-sensor-lamp"></div>
    ${isDriver
      ? `<div class="bay-header-row"><div class="bay-id-stencil">${slot.id}</div>${mySpotBadge}</div>`
      : `<div class="bay-header-row"><div class="bay-header-identification"><div class="bay-id-stencil">${slot.id}</div><span class="${eligibilityClass}">${eligibilityLabel}</span></div></div>`}
    <div class="bay-vehicle-zone">
      <span class="vehicle-silhouette${vehicleTypeLabelClass}">${icon}</span>
      <span class="stall-plate-code">${plateDisplay}</span>
    </div>
    <div class="bay-telemetry-foot${isDriver ? ' user-bay-foot' : ''}">
      <span${isDriver ? ' class="user-bay-subtext"' : ''}>${isDriver ? subText : sensorLabel}</span>
      ${isDriver
        ? `<span class="${eligibilityClass}">${eligibilityLabel}</span>`
        : `<span class="dist">${bayLabel}</span>`}
    </div>
  `;

  slotEl.classList.add('qr-revealable');
  slotEl.setAttribute('role', 'button');
  slotEl.tabIndex = 0;
  const revealQr = () => {
    showSlotQRCode(slot);
    if (isDriver) {
      logTelemetry('DRIVER', isMySpot
        ? `Selected assigned Bay ${slot.id}. Status: ${activeStatus}.`
        : `Inspected Bay ${slot.id}. Status: ${slot.state} (${slot.type}).`);
    }
  };
  slotEl.addEventListener('click', revealQr);
  slotEl.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      revealQr();
    }
  });
  return slotEl;
}

function renderParkingGrid() {
  renderFacilityDecks(
    dom.parkingLotGrid,
    false,
    null,
    null,
    dom.lotDeckLevelSelect.value,
    dom.parkingOverviewSearch.value
  );
  renderDriverParkingGrid();
}

function renderDriverParkingGrid() {
  if (!dom.driverParkingLotGrid) return;

  const activeStatus = state.activeTicket?.status || null;
  const isTicketActive = Boolean(state.activeTicket && ['READY', 'BOOKED', 'PARKED'].includes(activeStatus));
  const isSpotAssigned = Boolean(isTicketActive && ['BOOKED', 'PARKED'].includes(activeStatus) && state.activeTicket?.assignedSlot);
  const assignedSlotId = isSpotAssigned ? state.activeTicket.assignedSlot : null;

  // Update Driver Map Header Status Banner
  if (dom.userAssignedSpotText && dom.userAssignedSpotBox) {
    if (isSpotAssigned && assignedSlotId) {
      dom.userAssignedSpotBox.classList.add('has-active-pass');
      const statusDesc = activeStatus === 'PARKED'
        ? 'Parked & Active'
        : 'Gate Cleared · In-Transit';
      dom.userAssignedSpotText.innerHTML = `<span class="my-slot-callout">Bay ${assignedSlotId}</span> <span class="my-slot-sub">(${statusDesc})</span>`;
    } else if (isTicketActive) {
      dom.userAssignedSpotBox.classList.remove('has-active-pass');
      dom.userAssignedSpotText.textContent = 'Assigned upon scanning at Gate';
    } else if (activeStatus === 'CHECKED_OUT') {
      dom.userAssignedSpotBox.classList.remove('has-active-pass');
      dom.userAssignedSpotText.textContent = 'Completed (Discharged)';
    } else {
      dom.userAssignedSpotBox.classList.remove('has-active-pass');
      dom.userAssignedSpotText.textContent = 'No Active Pass';
    }
  }

  const selectedLevel = dom.driverDeckLevelSelect.value || String(state.decks[0]?.level ?? '');
  const selectedDeckSlots = state.slots.filter(slot => String(slot.level) === selectedLevel);
  const availCount = selectedDeckSlots.filter(isBayAvailable).length;
  const occupiedCount = selectedDeckSlots.filter(slot => slot.state === 'PARKED').length;
  if (dom.userMapAvailCount) dom.userMapAvailCount.textContent = availCount;
  if (dom.userMapOccupiedCount) dom.userMapOccupiedCount.textContent = occupiedCount;

  renderFacilityDecks(dom.driverParkingLotGrid, true, activeStatus, assignedSlotId, selectedLevel);
}

function isBayAvailable(slot) {
  return slot.state === 'AVAILABLE' && slot.sensorStatus === 'FUNCTIONING' && !slot.adminClosed;
}

function getSlotCompatibilityRank(slot, vehicleType) {
  const vehicle = normalizeVehicleType(vehicleType);
  if (slot.type === 'EV Charge') return ['EV SUV', 'EV Sedan'].includes(vehicle) ? 0 : null;
  if (slot.type === 'Motorcycle') return vehicle === 'Motorcycle' ? 0 : null;
  if (slot.type === 'SUV' || slot.type === 'Sedan') return ['SUV', 'Sedan'].includes(vehicle) ? 0 : null;
  if (slot.type === 'Standard') return 3;
  return null;
}

function isBayAvailableAfterRelease(slot) {
  return slot.sensorStatus === 'FUNCTIONING' && !slot.adminClosed;
}

function applySensorStateToSlot(slot, sensor) {
  slot.sensorStatus = sensor.status;
  slot.adminClosed = sensor.adminClosed;
  if (slot.state === 'AVAILABLE' || slot.state === 'OUT_OF_SERVICE') {
    slot.state = isBayAvailableAfterRelease(slot) ? 'AVAILABLE' : 'OUT_OF_SERVICE';
  }
}

async function refreshServerSensorState() {
  const response = await fetch('/api/sensors', { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load sensor status.');
  const sensors = await response.json();
  sensors.forEach(sensor => {
    const slot = state.slots.find(item => item.id === sensor.id);
    if (slot) applySensorStateToSlot(slot, sensor);
  });
  renderParkingGrid();
  renderDriverParkingGrid();
  if (state.currentUser?.role === 'ADMIN') {
    renderSensorHealth();
    updateStatsAndHeader();
  }
}

async function syncServerSensors() {
  try {
    await refreshServerSensorState();
  } catch (error) {
    console.warn('Could not sync sensor status:', error);
  }
}

function renderSensorHealth() {
  if (!dom.sensorHealthList) return;
  dom.sensorHealthList.replaceChildren();

  const selectedLevel = dom.sensorDeckLevelSelect.value;
  const levelSlots = state.slots.filter(slot =>
    !selectedLevel || String(slot.level) === selectedLevel
  );
  const visibleSlots = levelSlots.filter(slot => {
    if (!sensorSearchQuery) return true;
    const sensorStatus = slot.sensorStatus === 'FUNCTIONING' ? 'functioning ready healthy' : 'non-functioning faulty offline';
    const bayStatus = slot.state === 'OUT_OF_SERVICE'
      ? slot.adminClosed ? 'closed maintenance hold admin' : 'closed offline out of service'
      : slot.state === 'AVAILABLE' ? 'open available'
        : slot.state === 'BOOKED' ? `reserved in transit ${slot.plate || ''}`
          : `occupied parked ${slot.plate || ''}`;
    return `${slot.id} bay ${slot.type} ${sensorStatus} ${bayStatus}`.toLowerCase().includes(sensorSearchQuery);
  });

  const selectedDeck = state.decks.find(deck => String(deck.level) === selectedLevel);
  const deckLabel = selectedDeck ? ` on Deck Level ${selectedDeck.level}` : '';
  dom.sensorSearchCount.textContent = `Showing ${visibleSlots.length} of ${levelSlots.length} sensors${deckLabel}`;
  if (visibleSlots.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'sensor-search-empty';
    empty.textContent = 'No sensors match that search.';
    dom.sensorHealthList.appendChild(empty);
    return;
  }

  visibleSlots.forEach(slot => {
    const row = document.createElement('article');
    row.className = 'sensor-health-row';
    const description = document.createElement('div');
    description.className = 'sensor-health-description';

    const title = document.createElement('h4');
    title.textContent = `${slot.id}${slot.type === 'EV Charge' ? ' · EV' : ''}`;
    const status = document.createElement('p');
    status.className = `sensor-health-label ${slot.sensorStatus === 'FUNCTIONING' ? 'is-functioning' : 'is-fault'}`;
    status.textContent = slot.sensorStatus === 'FUNCTIONING' ? 'Functioning' : 'Non-functioning';
    const bayStatus = document.createElement('p');
    bayStatus.className = 'sensor-bay-label';
    bayStatus.textContent = slot.state === 'OUT_OF_SERVICE'
      ? slot.adminClosed ? 'Closed by admin' : 'Closed · sensor offline'
      : slot.state === 'AVAILABLE' ? 'Open'
        : slot.state === 'BOOKED' ? `Reserved · ${slot.plate || 'incoming'}`
          : `Occupied · ${slot.plate || 'vehicle'}`;
    description.append(title, status, bayStatus);

    const actions = document.createElement('div');
    actions.className = 'sensor-health-actions';
    actions.appendChild(createSensorActionButton(
      slot,
      'sensor',
      slot.sensorStatus === 'FUNCTIONING' ? 'Fault' : 'Ready',
      slot.sensorStatus === 'FUNCTIONING' ? 'action-danger' : 'action-secondary',
      false,
      slot.sensorStatus === 'FUNCTIONING' ? 'Mark sensor non-functioning' : 'Mark sensor functioning'
    ));
    actions.appendChild(createSensorActionButton(
      slot,
      'closure',
      slot.adminClosed ? 'Open' : 'Hold',
      'action-secondary',
      slot.adminClosed && slot.sensorStatus !== 'FUNCTIONING',
      slot.adminClosed ? 'Reopen bay' : 'Keep bay closed'
    ));
    row.append(description, actions);
    dom.sensorHealthList.appendChild(row);
  });
}

function createSensorActionButton(slot, action, label, styleClass, disabled = false, accessibleLabel = label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `action-btn action-sm ${styleClass}`;
  button.dataset.slotId = slot.id;
  button.dataset.sensorAction = action;
  button.disabled = disabled;
  button.textContent = label;
  button.setAttribute('aria-label', `${accessibleLabel} for bay ${slot.id}`);
  return button;
}

function setupAdminSensorEvents() {
  dom.sensorDeckLevelSelect.addEventListener('change', renderSensorHealth);
  dom.sensorSearchForm.addEventListener('submit', event => {
    event.preventDefault();
    sensorSearchQuery = dom.sensorSearchInput.value.trim().toLowerCase();
    renderSensorHealth();
  });

  dom.sensorHealthList.addEventListener('click', async event => {
    const button = event.target.closest('button[data-sensor-action]');
    if (!button || button.disabled || state.currentUser?.role !== 'ADMIN') return;

    const slot = state.slots.find(item => item.id === button.dataset.slotId);
    if (!slot) return;
    const update = button.dataset.sensorAction === 'sensor'
      ? { status: slot.sensorStatus === 'FUNCTIONING' ? 'NON_FUNCTIONING' : 'FUNCTIONING' }
      : { adminClosed: !slot.adminClosed };

    button.disabled = true;
    try {
      const response = await fetch(`/api/sensors/${encodeURIComponent(slot.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(update)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Sensor status update failed.');
      applySensorStateToSlot(slot, result);
      renderParkingGrid();
      renderSensorHealth();
      updateStatsAndHeader();
      logTelemetry('SENSOR', `Bay ${slot.id}: ${result.status === 'FUNCTIONING' ? 'sensor functioning' : 'sensor non-functioning'}${result.adminClosed ? ', bay closed by admin' : ''}.`);
    } catch (error) {
      button.disabled = false;
      logTelemetry('WARN', `Bay ${slot.id} sensor update failed: ${error.message}`);
    }
  });

  dom.clearLogBtn.addEventListener('click', async () => {
    try {
      await fetch('/api/logs', { method: 'DELETE' });
      await syncServerLogs(true);
    } catch (e) {
      dom.telemetryTerminal.innerHTML = '<div class="stream-line sys">[SYSTEM] Log stream cleared.</div>';
    }
  });
}

// ===================================================================
// STEP 4: LIVE TIMER & BILLING ENGINE
// ===================================================================
async function loadServerTickets() {
  try {
    const response = await fetch('/api/tickets', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load server tickets.');
    const tickets = await response.json();

    // Reset all slots to default state before applying currently active tickets
    state.slots.forEach(slot => {
      slot.state = isBayAvailableAfterRelease(slot) ? 'AVAILABLE' : 'OUT_OF_SERVICE';
      slot.ticketId = null;
      slot.plate = null;
      slot.occupiedSince = null;
    });

    tickets.forEach(ticket => {
      if (!['BOOKED', 'PARKED'].includes(ticket.status) || !ticket.assignedSlot) return;
      const slot = state.slots.find(item => item.id === ticket.assignedSlot);
      if (!slot) return;
      slot.state = ticket.status;
      slot.ticketId = ticket.ticketId;
      slot.plate = ticket.plate;
      slot.occupiedSince = ticket.parkedAt || ticket.entryTime;
    });

    if (state.currentUser?.role === 'ADMIN') {
      const previousAssignments = state.sessions
        .filter(ticket => ['BOOKED', 'PARKED'].includes(ticket.status))
        .map(ticket => `${ticket.ticketId}:${ticket.assignedSlot}:${ticket.status}`)
        .sort()
        .join('|');
      const nextAssignments = tickets
        .filter(ticket => ['BOOKED', 'PARKED'].includes(ticket.status))
        .map(ticket => `${ticket.ticketId}:${ticket.assignedSlot}:${ticket.status}`)
        .sort()
        .join('|');
      state.sessions = tickets;
      state.totalRevenue = tickets
        .filter(ticket => ticket.status === 'CHECKED_OUT')
        .reduce((total, ticket) => total + Number(ticket.totalFare || 0), 0);
      renderParkingGrid();
      renderSensorHealth();
      renderSessionTable();
      if (previousAssignments !== nextAssignments) renderFacilityLayoutSummary();
      updateStatsAndHeader();
    } else {
      renderDriverParkingGrid();
    }
  } catch (error) {
    console.warn('Could not load server tickets:', error);
    logTelemetry('WARN', `Ticket list sync failed: ${error.message}`);
  }
}

async function syncActiveTicket() {
  const activeTicket = state.activeTicket;
  if (state.currentUser?.role !== 'USER' || !activeTicket || ticketSyncInFlight) return;

  ticketSyncInFlight = true;
  try {
    const response = await fetch(`/api/tickets/${encodeURIComponent(activeTicket.ticketId)}`, { cache: 'no-store' });
    if (!response.ok) return;
    const remoteTicket = await response.json();
    if (state.currentUser?.role !== 'USER' || state.activeTicket?.ticketId !== remoteTicket.ticketId) return;

    const previousStatus = state.activeTicket.status;
    Object.assign(state.activeTicket, remoteTicket);
    const localTicket = state.sessions.find(ticket => ticket.ticketId === remoteTicket.ticketId);
    if (localTicket) Object.assign(localTicket, remoteTicket);
    else state.sessions.unshift(state.activeTicket);

    updateTicketStatusUI(state.activeTicket);
    dom.ticketSlot.textContent = remoteTicket.assignedSlot
      ? `Bay ${remoteTicket.assignedSlot}`
      : remoteTicket.status === 'BOOKED' ? 'SCAN BAY QR' : 'PENDING ENTRY SCAN';

    if (remoteTicket.status === 'CHECKED_OUT') {
      dom.ticketTimerClock.textContent = formatDuration(remoteTicket.totalDurationSec);
      dom.ticketCurrentFare.textContent = `$${Number(remoteTicket.totalFare).toFixed(2)}`;
      setDriverPassLock(false);

      // Immediately release bay slot locally
      if (remoteTicket.assignedSlot) {
        const releasedSlot = state.slots.find(s => s.id === remoteTicket.assignedSlot);
        if (releasedSlot) {
          releasedSlot.state = isBayAvailableAfterRelease(releasedSlot) ? 'AVAILABLE' : 'OUT_OF_SERVICE';
          releasedSlot.ticketId = null;
          releasedSlot.plate = null;
          releasedSlot.occupiedSince = null;
        }
      }
      loadServerTickets();
    } else {
      setDriverPassLock(true, remoteTicket);
    }

    renderDriverParkingGrid();
    if (previousStatus !== remoteTicket.status && document.querySelector('#driver-history-view').classList.contains('active')) {
      loadDriverHistory(state.currentUser);
    }
    ticketSyncWarningShown = false;
  } catch (error) {
    if (!ticketSyncWarningShown) console.warn('Ticket status sync failed:', error);
    ticketSyncWarningShown = true;
  } finally {
    ticketSyncInFlight = false;
  }
}

function masterTick() {
  if (state.activeTicket) {
    updateTicketMeterUI(state.activeTicket);
  }
  renderSessionTable();
}

function formatDuration(totalSeconds) {
  const hrs = Math.floor(totalSeconds / 3600).toString().padStart(2, '0');
  const mins = Math.floor((totalSeconds % 3600) / 60).toString().padStart(2, '0');
  const secs = (totalSeconds % 60).toString().padStart(2, '0');
  return `${hrs}:${mins}:${secs}`;
}

// ===================================================================
// STEP 5: ACTIVITY TABLE & TELEMETRY
// ===================================================================
function renderSessionTable() {
  if (!dom.sessionTableBody) return;

  dom.sessionTableBody.innerHTML = '';
  const now = new Date();
  const overviewQuery = dom.parkingOverviewSearch.value.trim().toLowerCase();
  const ledgerQuery = dom.activityLedgerSearch.value.trim().toLowerCase();
  const matchesQuery = (session, query) => [
      session.ticketId, session.plate, session.driverName, session.ownerEmail,
      session.vehicleType, session.assignedSlot, session.status
    ].filter(Boolean).join(' ').toLowerCase().includes(query);
  const newestFirstSessions = state.sessions.slice().sort((first, second) =>
    new Date(second.createdAt || second.entryTime || 0) - new Date(first.createdAt || first.entryTime || 0)
  );
  const matchingSessions = overviewQuery || ledgerQuery
    ? newestFirstSessions.filter(session =>
      (!overviewQuery || matchesQuery(session, overviewQuery))
      && (!ledgerQuery || matchesQuery(session, ledgerQuery))
    )
    : newestFirstSessions;

  if (!matchingSessions.length) {
    const row = document.createElement('tr');
    const message = document.createElement('td');
    message.colSpan = 9;
    message.className = 'parking-search-empty';
    message.textContent = overviewQuery || ledgerQuery
      ? 'No vehicle activity matches this search.'
      : 'No vehicle activity yet.';
    row.appendChild(message);
    dom.sessionTableBody.appendChild(row);
    return;
  }

  matchingSessions.forEach(session => {
    const tr = document.createElement('tr');

    let durationStr = '---';
    let costStr = `$${session.totalFare.toFixed(2)}`;

    const billingStartTime = session.billingStartTime || session.entryTime;
    if (billingStartTime) {
      if (session.status === 'CHECKED_OUT') {
        durationStr = formatDuration(session.totalDurationSec);
      } else {
        const sec = Math.max(0, Math.floor((now - new Date(billingStartTime)) / 1000));
        durationStr = formatDuration(sec);
        const liveCost = sec > 0
          ? Math.max(state.pricing.minFare, +((sec / 3600) * state.pricing.hourlyRate).toFixed(2))
          : 0;
        costStr = `$${liveCost.toFixed(2)}`;
      }
    }

    let statusPill = 'READY';
    let pillColor = 'var(--text-muted)';
    if (session.status === 'READY') { statusPill = 'ISSUED'; pillColor = 'var(--brand-primary)'; }
    if (session.status === 'BOOKED') { statusPill = 'IN-TRANSIT'; pillColor = 'var(--state-transit)'; }
    if (session.status === 'PARKED') { statusPill = 'PARKED'; pillColor = 'var(--state-parked)'; }
    if (session.status === 'CHECKED_OUT') { statusPill = 'CLEARED'; pillColor = 'var(--state-available)'; }

    tr.innerHTML = `
      <td style="font-family: var(--font-mono); font-weight:600;">${session.ticketId}</td>
      <td style="font-family: var(--font-mono); color: var(--text-high); font-weight:600;">${session.plate}</td>
      <td style="color: var(--text-medium);">${normalizeVehicleType(session.vehicleType)}</td>
      <td><strong style="color: var(--state-transit); font-family: var(--font-mono);">${session.assignedSlot || 'Unassigned'}</strong></td>
      <td style="font-size: 0.78rem; color: var(--text-muted);">${session.entryTime ? new Date(session.entryTime).toLocaleTimeString() : 'Pending'}</td>
      <td><span style="font-family: var(--font-mono); font-size:0.75rem; font-weight:700; color: ${pillColor};">${statusPill}</span></td>
      <td style="font-family: var(--font-mono);">${durationStr}</td>
      <td style="font-family: var(--font-mono); font-weight:700; color: var(--text-high);">${costStr}</td>
      <td>
        ${session.status !== 'CHECKED_OUT' && session.status !== 'READY' ? 
          `<button class="action-btn action-secondary action-sm" onclick="quickExitSession('${session.ticketId}')">Discharge ➔</button>` : 
          `<span style="color: var(--text-muted); font-size:0.75rem; font-family: var(--font-mono);">Archived</span>`}
      </td>
    `;

    dom.sessionTableBody.appendChild(tr);
  });
}

window.quickExitSession = function(ticketId) {
  const session = state.sessions.find(s => s.ticketId === ticketId);
  if (session) {
    processExitScan(session);
  }
};

function updateStatsAndHeader() {
  const availableCount = state.slots.filter(s => s.state === 'AVAILABLE').length;
  const bookedCount = state.slots.filter(s => s.state === 'BOOKED').length;
  const parkedCount = state.slots.filter(s => s.state === 'PARKED').length;

  dom.statAvailableSlots.textContent = availableCount;
  dom.statBookedSlots.textContent = bookedCount;
  dom.statParkedSlots.textContent = parkedCount;
  dom.statRevenue.textContent = `$${state.totalRevenue.toFixed(2)}`;
}

// ===================================================================
// STEP 6: REAL-TIME TELEMETRY STREAM & MULTI-DEVICE LOG SYNC
// ===================================================================
let logSyncInFlight = false;
const knownLogIds = new Set();
state.lastLogId = 0;

function appendLogLine(log) {
  if (!dom.telemetryTerminal) return;
  const line = document.createElement('div');
  let typeClass = '';
  const channel = log.channel || 'SYSTEM';
  if (channel === 'SYSTEM') typeClass = 'sys';
  else if (channel.includes('GATE')) typeClass = 'gate';
  else if (channel.includes('WARN')) typeClass = 'warn';

  let timeStr;
  try {
    timeStr = new Date(log.timestamp).toLocaleTimeString();
  } catch {
    timeStr = new Date().toLocaleTimeString();
  }

  line.className = `stream-line ${typeClass}`;
  if (log.id) line.dataset.logId = log.id;
  line.textContent = `[${timeStr}] [${channel}] ${log.message}`;

  dom.telemetryTerminal.appendChild(line);

  // Keep DOM terminal bounded to avoid memory buildup
  while (dom.telemetryTerminal.children.length > 250) {
    dom.telemetryTerminal.removeChild(dom.telemetryTerminal.firstChild);
  }

  dom.telemetryTerminal.scrollTop = dom.telemetryTerminal.scrollHeight;
}

async function syncServerLogs(fullReset = false) {
  if (state.currentUser?.role !== 'ADMIN' || logSyncInFlight) return;
  logSyncInFlight = true;
  try {
    const sinceParam = (fullReset || !state.lastLogId) ? '' : `?since=${state.lastLogId}`;
    const response = await fetch(`/api/logs${sinceParam}`, { cache: 'no-store' });
    if (!response.ok) return;
    const logs = await response.json();

    if (fullReset) {
      dom.telemetryTerminal.innerHTML = '';
      knownLogIds.clear();
      state.lastLogId = 0;
    }

    // Detect if logs were cleared on another device (server IDs reset to 1)
    if (!fullReset && state.lastLogId > 1 && logs.length === 0) {
      const checkRes = await fetch('/api/logs', { cache: 'no-store' });
      if (checkRes.ok) {
        const allLogs = await checkRes.json();
        if (allLogs.length > 0 && allLogs[allLogs.length - 1].id < state.lastLogId) {
          dom.telemetryTerminal.innerHTML = '';
          knownLogIds.clear();
          state.lastLogId = 0;
          allLogs.forEach(log => {
            knownLogIds.add(log.id);
            state.lastLogId = Math.max(state.lastLogId, log.id);
            appendLogLine(log);
          });
          return;
        }
      }
    }

    logs.forEach(log => {
      if (!knownLogIds.has(log.id)) {
        knownLogIds.add(log.id);
        state.lastLogId = Math.max(state.lastLogId || 0, log.id);
        appendLogLine(log);
      }
    });
  } catch (err) {
    console.warn('Log sync error:', err);
  } finally {
    logSyncInFlight = false;
  }
}

async function logTelemetry(channel, message) {
  try {
    const res = await fetch('/api/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel,
        message,
        timestamp: new Date().toISOString()
      })
    });
    if (res.ok) {
      const savedLog = await res.json();
      if (!knownLogIds.has(savedLog.id)) {
        knownLogIds.add(savedLog.id);
        state.lastLogId = Math.max(state.lastLogId || 0, savedLog.id);
        appendLogLine(savedLog);
      }
      return;
    }
  } catch (err) {
    // Network or offline fallback
  }

  appendLogLine({
    id: Date.now(),
    timestamp: new Date().toISOString(),
    channel,
    message
  });
}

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
    manufacturer: '',
    vehicleType: 'Sedan',
    evEarlyBookingEnabled: false,
    evBookingLivesRemaining: 3,
    evBookingLivesMonth: '',
    evBookingCooldownUntil: null,
    notes: ''
  },
  adminProfile: null,
  demoAccountsEnabled: false,

  // Parking Bays (A-01 to A-08)
  slots: [
    { id: 'A-01', type: 'Sedan', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-02', type: 'Sedan', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-03', type: 'EV Sedan/SUV', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-04', type: 'Sedan', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-05', type: 'Sedan', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-06', type: 'EV Sedan/SUV', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-07', type: 'Motorcycle', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null },
    { id: 'A-08', type: 'EV Motorcycle', state: 'AVAILABLE', ticketId: null, plate: null, sensorStatus: 'FUNCTIONING', adminClosed: false, occupiedSince: null }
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
    isProcessing: false,
    selectedSlot: null
  },
  payment: {
    ticketId: null,
    selectedMethod: null,
    isProcessing: false
  },
  evLifePurchase: {
    purchaseId: null,
    provider: null,
    isProcessing: false
  },

  pricing: {
    hourlyRate: 30.00,
    gracePeriodMinutes: 5
  },

  totalRevenue: 0.00,
  revenueReport: null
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
  signupConfirmPassword: document.getElementById('signupConfirmPassword'),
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
  ticketFareLabel: document.getElementById('ticketFareLabel'),
  ticketCurrentFare: document.getElementById('ticketCurrentFare'),
  slotScanEntry: document.getElementById('slotScanEntry'),
  openSlotScannerBtn: document.getElementById('openSlotScannerBtn'),
  slotScanPanel: document.getElementById('slotScanPanel'),
  driverSlotReader: document.getElementById('driverSlotReader'),
  slotScanFeedback: document.getElementById('slotScanFeedback'),
  slotScanTarget: document.getElementById('slotScanTarget'),
  slotScanDescription: document.getElementById('slotScanDescription'),
  reserveSelectedSlotBtn: document.getElementById('reserveSelectedSlotBtn'),
  evBookingDurationField: document.getElementById('evBookingDurationField'),
  evBookingDuration: document.getElementById('evBookingDuration'),
  evBookingPresetBtns: document.querySelectorAll('[data-ev-booking-minutes]'),
  startSlotScanBtn: document.getElementById('startSlotScanBtn'),
  simulateSelectedSlotBtn: document.getElementById('simulateSelectedSlotBtn'),
  scanSlotPhotoBtn: document.getElementById('scanSlotPhotoBtn'),
  slotQrPhotoInput: document.getElementById('slotQrPhotoInput'),
  stopSlotScanBtn: document.getElementById('stopSlotScanBtn'),
  closeSlotScannerBtn: document.getElementById('closeSlotScannerBtn'),
  slotQrDialog: document.getElementById('slotQrDialog'),
  ticketPaymentPanel: document.getElementById('ticketPaymentPanel'),
  ticketPaymentTitle: document.getElementById('ticketPaymentTitle'),
  ticketPaymentDescription: document.getElementById('ticketPaymentDescription'),
  ticketPaymentAmount: document.getElementById('ticketPaymentAmount'),
  paymentMethodChoices: document.getElementById('paymentMethodChoices'),
  chooseCashPaymentBtn: document.getElementById('chooseCashPaymentBtn'),
  chooseOnlinePaymentBtn: document.getElementById('chooseOnlinePaymentBtn'),
  cashPaymentConfirmation: document.getElementById('cashPaymentConfirmation'),
  confirmCashPaymentBtn: document.getElementById('confirmCashPaymentBtn'),
  onlinePaymentOptions: document.getElementById('onlinePaymentOptions'),
  paymentProviderBtns: document.querySelectorAll('[data-payment-provider]'),
  paymentBackBtns: document.querySelectorAll('[data-payment-back]'),
  ticketPaymentFeedback: document.getElementById('ticketPaymentFeedback'),
  ticketPaymentReceipt: document.getElementById('ticketPaymentReceipt'),
  ticketPaymentReceiptDetails: document.getElementById('ticketPaymentReceiptDetails'),
  closeSlotQrDialog: document.getElementById('closeSlotQrDialog'),
  slotQrCode: document.getElementById('slotQrCode'),
  slotQrDescription: document.getElementById('slotQrDescription'),
  slotQrInstruction: document.getElementById('slotQrInstruction'),
  slotManualCode: document.getElementById('slotManualCode'),
  jumpToScannerBtn: document.getElementById('jumpToScannerBtn'),

  // Driver Profile View
  profileForm: document.getElementById('profileForm'),
  profileFullName: document.getElementById('profileFullName'),
  profilePhone: document.getElementById('profilePhone'),
  profileDriverLicenseNumber: document.getElementById('profileDriverLicenseNumber'),
  profileNidNumber: document.getElementById('profileNidNumber'),
  profileEmail: document.getElementById('profileEmail'),
  profilePlate: document.getElementById('profilePlate'),
  profileManufacturer: document.getElementById('profileManufacturer'),
  profileVehicleType: document.getElementById('profileVehicleType'),
  evEarlyBookingSettings: document.getElementById('evEarlyBookingSettings'),
  profileEvEarlyBookingEnabled: document.getElementById('profileEvEarlyBookingEnabled'),
  evBookingLives: document.getElementById('evBookingLives'),
  evBookingLifePurchase: document.getElementById('evBookingLifePurchase'),
  buyEvBookingLivesBtn: document.getElementById('buyEvBookingLivesBtn'),
  evBookingLifePaymentOptions: document.getElementById('evBookingLifePaymentOptions'),
  evBookingLifeProviderBtns: document.querySelectorAll('[data-ev-life-provider]'),
  cancelEvBookingLifePurchaseBtn: document.getElementById('cancelEvBookingLifePurchaseBtn'),
  evBookingLifePurchaseFeedback: document.getElementById('evBookingLifePurchaseFeedback'),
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
  adminUsersSearch: document.getElementById('adminUsersSearch'),
  refreshAdminUsersBtn: document.getElementById('refreshAdminUsersBtn'),
  adminUsersSummary: document.getElementById('adminUsersSummary'),
  adminUsersFeedback: document.getElementById('adminUsersFeedback'),
  adminUsersTableBody: document.getElementById('adminUsersTableBody'),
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
  idBadgeManufacturer: document.getElementById('idBadgeManufacturer'),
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
  openRevenueDetailsBtn: document.getElementById('openRevenueDetailsBtn'),
  refreshRevenueReportBtn: document.getElementById('refreshRevenueReportBtn'),
  backToRevenueOverviewBtn: document.getElementById('backToRevenueOverviewBtn'),
  revenueReportUpdatedAt: document.getElementById('revenueReportUpdatedAt'),
  revenueReportFeedback: document.getElementById('revenueReportFeedback'),
  revenueParkingTotal: document.getElementById('revenueParkingTotal'),
  revenueLifeTopUpTotal: document.getElementById('revenueLifeTopUpTotal'),
  revenueGrandTotal: document.getElementById('revenueGrandTotal'),
  revenuePieChart: document.getElementById('revenuePieChart'),
  revenuePieLegend: document.getElementById('revenuePieLegend'),
  revenueMonthlyChart: document.getElementById('revenueMonthlyChart'),
  revenueTransactionCount: document.getElementById('revenueTransactionCount'),
  revenueTransactionsBody: document.getElementById('revenueTransactionsBody'),
  parkingLotGrid: document.getElementById('parkingLotGrid'),
  lotDeckLevelSelect: document.getElementById('lotDeckLevelSelect'),
  parkingOverviewSearch: document.getElementById('parkingOverviewSearch'),
  parkingLevelFeedback: document.getElementById('parkingLevelFeedback'),
  activityLedgerSearch: document.getElementById('activityLedgerSearch'),
  addDeckForm: document.getElementById('addDeckForm'),
  newDeckLevel: document.getElementById('newDeckLevel'),
  newDeckZoneName: document.getElementById('newDeckZoneName'),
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
let ticketListSyncWarningShown = false;
let revenueReportSyncInFlight = false;
let revenueReportLastAttemptAt = 0;
let sensorSearchQuery = '';
let adminUsers = [];

// ===================================================================
// INITIALIZATION
// ===================================================================
document.addEventListener('DOMContentLoaded', async () => {
  setupThemeToggle();
  setupAuthEvents();
  setupNavigation();
  setupAdminRevenueEvents();
  setupDriverPassEvents();
  setupTicketPaymentEvents();
  setupEvBookingLifePurchaseEvents();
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
    button.textContent = isDark ? 'Light mode' : 'Dark mode';
    button.setAttribute('aria-label', `Switch to ${isDark ? 'light' : 'dark'} mode`);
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

  const validateSignupPasswordMatch = () => {
    const mismatch = dom.signupConfirmPassword.value
      && dom.signupConfirmPassword.value !== dom.signupPassword.value;
    dom.signupConfirmPassword.setCustomValidity(mismatch ? 'Passwords do not match.' : '');
  };
  dom.signupPassword.addEventListener('input', validateSignupPasswordMatch);
  dom.signupConfirmPassword.addEventListener('input', validateSignupPasswordMatch);

  dom.signupForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submitButton = dom.signupForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    dom.signupFeedback.className = 'auth-alert hidden';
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
      dom.signupPassword.value = '';
      dom.signupConfirmPassword.value = '';
      dom.signupFeedback.textContent = 'Your account was submitted for administrator approval. You can sign in after it is approved.';
      dom.signupFeedback.className = 'auth-alert is-success';
    } catch (error) {
      dom.signupFeedback.textContent = error.message;
      dom.signupFeedback.className = 'auth-alert';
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
    state.revenueReport = null;
    state.totalRevenue = 0;
    updateStatsAndHeader();
    loadAdminProfile(user);
    loadServerTickets();
    loadAdminRevenueReport(true);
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
  if (dom.ticketCurrentFare) dom.ticketCurrentFare.textContent = '৳0.00';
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

function setupAdminRevenueEvents() {
  dom.openRevenueDetailsBtn?.addEventListener('click', () => {
    switchView('revenue-detail-view');
    if (state.revenueReport) {
      renderAdminRevenueReport(state.revenueReport);
      setRevenueReportFeedback('Refreshing revenue records…');
    } else {
      setRevenueReportFeedback('Loading revenue records…');
    }
    loadAdminRevenueReport(true);
  });
  dom.refreshRevenueReportBtn?.addEventListener('click', () => {
    loadAdminRevenueReport(true);
  });
  dom.backToRevenueOverviewBtn?.addEventListener('click', () => {
    switchView('admin-view');
  });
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
  const {
    fullName, phone, email, plate, manufacturer, vehicleType, evEarlyBookingEnabled,
    evBookingCooldownUntil, notes
  } = profile;
  localStorage.setItem(getProfileStorageKey(email), JSON.stringify({
    fullName, phone, email, plate, manufacturer, vehicleType, evEarlyBookingEnabled,
    evBookingCooldownUntil, notes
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
    const level = Number(dom.newDeckLevel.value);
    const deckAlreadyExists = state.decks.some(deck => deck.level === level);
    submitFacilityEdit(
      dom.addDeckForm,
      deckAlreadyExists ? '/api/facility/zones' : '/api/facility/decks',
      {
        level,
        zoneName: dom.newDeckZoneName.value.trim()
      },
      deckAlreadyExists ? `Zone added to Deck ${level}.` : `Deck ${level} and its first zone added.`
    );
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
    if (type.includes('motorcycle')) return 'EV Motorcycle';
    return type.includes('suv') ? 'EV SUV' : 'EV Sedan';
  }
  if (type.includes('motorcycle')) return 'Motorcycle';
  if (type.includes('suv')) return 'SUV';
  return 'Sedan';
}

function isEvVehicleType(vehicleType) {
  return /^EV\s+(SUV|SEDAN|MOTORCYCLE)$/i.test(String(vehicleType || '').trim());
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
    manufacturer: storedProfile.manufacturer || serverProfile.manufacturer || '',
    vehicleType: storedProfile.vehicleType || serverProfile.vehicleType || 'Sedan',
    evEarlyBookingEnabled: typeof serverProfile.evEarlyBookingEnabled === 'boolean'
      ? serverProfile.evEarlyBookingEnabled
      : storedProfile.evEarlyBookingEnabled === true,
    evBookingLivesRemaining: Number.isInteger(Number(serverProfile.evBookingLivesRemaining))
      ? Number(serverProfile.evBookingLivesRemaining)
      : 3,
    evBookingLivesMonth: serverProfile.evBookingLivesMonth || '',
    evBookingCooldownUntil: serverProfile.evBookingCooldownUntil || null,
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
    manufacturer: profile.manufacturer,
    vehicleType: normalizeVehicleType(profile.vehicleType),
    evEarlyBookingEnabled: profile.evEarlyBookingEnabled,
    evBookingLivesRemaining: profile.evBookingLivesRemaining,
    evBookingLivesMonth: profile.evBookingLivesMonth,
    evBookingCooldownUntil: profile.evBookingCooldownUntil,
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
  if (dom.profileManufacturer) dom.profileManufacturer.value = profile.manufacturer || '';
  if (dom.profileVehicleType) dom.profileVehicleType.value = normalizeVehicleType(profile.vehicleType);
  if (dom.profileEvEarlyBookingEnabled) {
    dom.profileEvEarlyBookingEnabled.checked = profile.evEarlyBookingEnabled === true;
  }
  updateEvEarlyBookingProfileControls();
  renderEvBookingLives();
  if (dom.profileNotes) dom.profileNotes.value = profile.notes || '';
}

function updateEvEarlyBookingProfileControls() {
  const isEv = isEvVehicleType(dom.profileVehicleType?.value);
  if (dom.evEarlyBookingSettings) dom.evEarlyBookingSettings.hidden = !isEv;
  if (!isEv && dom.profileEvEarlyBookingEnabled) {
    dom.profileEvEarlyBookingEnabled.checked = false;
  }
}

function renderEvBookingLives() {
  const remaining = Number(state.userProfile?.evBookingLivesRemaining);
  const cooldownUntil = Date.parse(state.userProfile?.evBookingCooldownUntil || '');
  const coolingDown = Number.isFinite(cooldownUntil) && cooldownUntil > Date.now();
  const livesMessage = Number.isInteger(remaining)
    ? `${remaining} of 3 EV early-booking lives remaining this month. They reset next month.`
    : 'Your monthly EV booking lives are loading.';
  if (dom.evBookingLives) {
    dom.evBookingLives.textContent = coolingDown
      ? `${livesMessage} Another EV booking is available after ${new Date(cooldownUntil).toLocaleTimeString()}.`
      : livesMessage;
  }
  if (dom.evBookingLifePurchase) {
    const livesDepleted = Number.isInteger(remaining) && remaining === 0;
    dom.evBookingLifePurchase.hidden = !livesDepleted;
    if (!livesDepleted && dom.evBookingLifePaymentOptions) {
      dom.evBookingLifePaymentOptions.hidden = true;
    }
    if (
      livesDepleted
      && dom.evBookingLifePurchaseFeedback?.classList.contains('is-success')
    ) {
      dom.evBookingLifePurchaseFeedback.hidden = true;
      dom.evBookingLifePurchaseFeedback.textContent = '';
    }
  }
}

function renderDriverProfileBadge() {
  const profile = state.userProfile || {};
  const name = profile.fullName || 'Driver';
  const plate = profile.plate || 'NO PLATE';
  const manufacturer = profile.manufacturer || 'Not provided';
  const vehicleType = normalizeVehicleType(profile.vehicleType);
  const phone = profile.phone || 'Not provided';
  const notes = profile.notes || 'None';

  if (dom.idBadgeName) dom.idBadgeName.textContent = name;
  if (dom.idBadgePlate) dom.idBadgePlate.textContent = plate.toUpperCase();
  if (dom.idBadgeManufacturer) dom.idBadgeManufacturer.textContent = manufacturer;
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
      manufacturer: dom.profileManufacturer.value.trim(),
      vehicleType: dom.profileVehicleType.value,
      evEarlyBookingEnabled: isEvVehicleType(dom.profileVehicleType.value)
        && dom.profileEvEarlyBookingEnabled.checked,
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

      state.userProfile = {
        ...result,
        evBookingLivesRemaining: Number.isInteger(Number(result.evBookingLivesRemaining))
          ? Number(result.evBookingLivesRemaining)
          : state.userProfile.evBookingLivesRemaining,
        evBookingLivesMonth: result.evBookingLivesMonth || state.userProfile.evBookingLivesMonth,
        evBookingCooldownUntil: result.evBookingCooldownUntil || state.userProfile.evBookingCooldownUntil
      };
      saveLocalDriverProfile(result);
      dom.profileFeedbackBox.classList.remove('hidden');
      dom.profileFeedbackMsg.textContent = 'Profile updated successfully!';
      applyProfileToPassForm(result);
      updateEvEarlyBookingProfileControls();
      renderEvBookingLives();
      renderDriverProfileBadge();
      logTelemetry('USER_PORTAL', `Driver profile updated: ${result.fullName} / ${result.plate}`);
    } catch (error) {
      dom.profileFeedbackBox.classList.remove('hidden');
      dom.profileFeedbackMsg.textContent = error.message;
    } finally {
      submitButton.disabled = false;
    }
  });

  dom.profileVehicleType.addEventListener('change', updateEvEarlyBookingProfileControls);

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
  void loadAdminUsers();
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

async function loadAdminUsers() {
  if (state.currentUser?.role !== 'ADMIN') return;
  dom.adminUsersSummary.textContent = 'Loading driver accounts…';
  dom.adminUsersFeedback.textContent = '';
  dom.adminUsersFeedback.className = 'facility-edit-feedback';
  try {
    const response = await fetch('/api/admin/users', { cache: 'no-store' });
    const users = await response.json();
    if (!response.ok) throw new Error(users.error || 'Could not load driver accounts.');
    adminUsers = users;
    renderAdminUsers();
  } catch (error) {
    adminUsers = [];
    renderAdminUsers();
    dom.adminUsersSummary.textContent = 'Driver accounts could not be loaded.';
    dom.adminUsersFeedback.textContent = error.message;
    dom.adminUsersFeedback.classList.add('is-error');
  }
}

function renderAdminUsers() {
  dom.adminUsersTableBody.replaceChildren();
  const searchTerm = dom.adminUsersSearch.value.trim().toLocaleLowerCase();
  const users = adminUsers.filter(user =>
    String(user.fullName || '').toLocaleLowerCase().includes(searchTerm)
    || String(user.phone || '').toLocaleLowerCase().includes(searchTerm)
  );
  const pendingCount = adminUsers.filter(user => user.approvalStatus === 'PENDING').length;
  dom.adminUsersSummary.textContent = searchTerm
    ? `${users.length} matching account${users.length === 1 ? '' : 's'} of ${adminUsers.length} · ${pendingCount} awaiting approval`
    : `${adminUsers.length} driver account${adminUsers.length === 1 ? '' : 's'} · ${pendingCount} awaiting approval`;
  if (!users.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 11;
    cell.textContent = searchTerm ? 'No driver accounts match this name or phone number.' : 'No driver accounts found.';
    row.appendChild(cell);
    dom.adminUsersTableBody.appendChild(row);
    return;
  }

  for (const user of users) {
    const row = document.createElement('tr');
    const values = [
      user.fullName,
      user.email,
      user.phone,
      user.driverLicenseNumber,
      user.nidNumber,
      user.manufacturer,
      user.vehicleType,
      user.evEarlyBookingEnabled ? 'Enabled' : 'Disabled',
      user.notes
    ];
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value || '—';
      row.appendChild(cell);
    }

    const statusCell = document.createElement('td');
    const statusBadge = document.createElement('span');
    statusBadge.className = `admin-user-status status-${String(user.approvalStatus || '').toLowerCase()}`;
    statusBadge.textContent = user.approvalStatus || 'UNKNOWN';
    statusCell.appendChild(statusBadge);
    row.appendChild(statusCell);

    const actionsCell = document.createElement('td');
    actionsCell.className = 'admin-user-actions';
    const nextStatus = user.approvalStatus === 'APPROVED' ? 'DEACTIVATED' : 'APPROVED';
    const actionButton = document.createElement('button');
    actionButton.type = 'button';
    actionButton.className = `action-btn ${nextStatus === 'DEACTIVATED' ? 'action-danger' : 'action-secondary'} admin-user-action`;
    actionButton.dataset.userEmail = user.email;
    actionButton.dataset.approvalStatus = nextStatus;
    actionButton.textContent = nextStatus === 'DEACTIVATED'
      ? 'Deactivate'
      : user.approvalStatus === 'PENDING' ? 'Approve' : 'Reactivate';
    actionButton.setAttribute(
      'aria-label',
      `${actionButton.textContent} ${user.fullName || user.email}`
    );
    actionsCell.appendChild(actionButton);

    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'action-btn action-danger admin-user-action';
    deleteButton.dataset.userEmail = user.email;
    deleteButton.dataset.userDelete = 'true';
    deleteButton.textContent = 'Delete permanently';
    deleteButton.setAttribute('aria-label', `Permanently delete ${user.fullName || user.email}`);
    actionsCell.appendChild(deleteButton);

    row.appendChild(actionsCell);
    dom.adminUsersTableBody.appendChild(row);
  }
}

async function permanentlyDeleteAdminUser(button) {
  if (state.currentUser?.role !== 'ADMIN') return;
  const email = button.dataset.userEmail;
  const confirmed = window.confirm(
    `Permanently delete ${email}? This removes the profile, vehicles, EV booking data, all booking/parking/payment history, and matching local migration backups. System logs will remain. This cannot be undone.`
  );
  if (!confirmed) return;

  button.disabled = true;
  dom.adminUsersFeedback.textContent = '';
  dom.adminUsersFeedback.className = 'facility-edit-feedback';
  try {
    const response = await fetch(`/api/admin/users/${encodeURIComponent(email)}`, {
      method: 'DELETE'
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error || 'Could not permanently delete this account.');
      error.accountDeleted = result.accountDeleted === true;
      throw error;
    }
    await loadAdminUsers();
    dom.adminUsersFeedback.textContent = result.accountDeleted
      ? `${email} and its linked history were permanently deleted. System logs were kept.`
      : `No live account was found for ${email}; matching local backup records were removed.`;
    dom.adminUsersFeedback.classList.add('is-success');
  } catch (error) {
    if (error.accountDeleted) await loadAdminUsers();
    dom.adminUsersFeedback.textContent = error.message;
    dom.adminUsersFeedback.classList.add('is-error');
    button.disabled = false;
  }
}

async function updateAdminUserStatus(button) {
  if (state.currentUser?.role !== 'ADMIN') return;
  const email = button.dataset.userEmail;
  const approvalStatus = button.dataset.approvalStatus;
  if (approvalStatus === 'DEACTIVATED'
    && !window.confirm(`Deactivate ${email}? They will lose sign-in access; their parking history will be preserved.`)) {
    return;
  }

  button.disabled = true;
  dom.adminUsersFeedback.textContent = '';
  dom.adminUsersFeedback.className = 'facility-edit-feedback';
  try {
    const response = await fetch('/api/admin/users/status', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, approvalStatus })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not update driver account.');
    await loadAdminUsers();
    dom.adminUsersFeedback.textContent = approvalStatus === 'APPROVED'
      ? `${email} can now sign in.`
      : `${email} was deactivated. Parking history was preserved.`;
    dom.adminUsersFeedback.classList.add('is-success');
  } catch (error) {
    dom.adminUsersFeedback.textContent = error.message;
    dom.adminUsersFeedback.classList.add('is-error');
    button.disabled = false;
  }
}

function setupAdminProfileEvents() {
  if (!dom.adminProfileForm) return;
  dom.refreshAdminUsersBtn.addEventListener('click', loadAdminUsers);
  dom.adminUsersSearch.addEventListener('input', renderAdminUsers);
  dom.adminUsersTableBody.addEventListener('click', event => {
    const button = event.target.closest('button[data-user-email]');
    if (!button) return;
    if (button.dataset.userDelete) {
      void permanentlyDeleteAdminUser(button);
      return;
    }
    void updateAdminUserStatus(button);
  });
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
      bookingType: isEvVehicleType(vehicleType) ? 'EV_CHARGING' : 'RESERVE',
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

function setupEvBookingLifePurchaseEvents() {
  if (dom.buyEvBookingLivesBtn) {
    dom.buyEvBookingLivesBtn.addEventListener('click', () => {
      if (
        state.currentUser?.role !== 'USER'
        || Number(state.userProfile?.evBookingLivesRemaining) !== 0
        || state.evLifePurchase.isProcessing
      ) return;
      if (dom.evBookingLifePurchaseFeedback) {
        dom.evBookingLifePurchaseFeedback.hidden = true;
        dom.evBookingLifePurchaseFeedback.textContent = '';
      }
      if (dom.evBookingLifePaymentOptions) dom.evBookingLifePaymentOptions.hidden = false;
    });
  }

  dom.evBookingLifeProviderBtns.forEach(button => {
    button.addEventListener('click', () => {
      purchaseEvBookingLives(button.dataset.evLifeProvider);
    });
  });

  if (dom.cancelEvBookingLifePurchaseBtn) {
    dom.cancelEvBookingLifePurchaseBtn.addEventListener('click', () => {
      if (state.evLifePurchase.isProcessing) return;
      if (dom.evBookingLifePaymentOptions) dom.evBookingLifePaymentOptions.hidden = true;
    });
  }
}

function createEvLifePurchaseRequestId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `ev-lives-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function setEvLifePurchaseProcessing(isProcessing) {
  if (dom.buyEvBookingLivesBtn) dom.buyEvBookingLivesBtn.disabled = isProcessing;
  if (dom.cancelEvBookingLifePurchaseBtn) dom.cancelEvBookingLifePurchaseBtn.disabled = isProcessing;
  dom.evBookingLifeProviderBtns.forEach(button => {
    button.disabled = isProcessing;
  });
}

async function purchaseEvBookingLives(provider) {
  if (
    state.currentUser?.role !== 'USER'
    || !isEvVehicleType(state.userProfile?.vehicleType)
    || Number(state.userProfile?.evBookingLivesRemaining) !== 0
    || state.evLifePurchase.isProcessing
  ) return;

  state.evLifePurchase.isProcessing = true;
  if (!state.evLifePurchase.purchaseId || state.evLifePurchase.provider !== provider) {
    state.evLifePurchase.purchaseId = createEvLifePurchaseRequestId();
    state.evLifePurchase.provider = provider;
  }
  setEvLifePurchaseProcessing(true);
  if (dom.evBookingLifePurchaseFeedback) {
    dom.evBookingLifePurchaseFeedback.hidden = false;
    dom.evBookingLifePurchaseFeedback.className =
      'payment-feedback ev-booking-life-purchase-feedback is-processing';
    dom.evBookingLifePurchaseFeedback.textContent = `Processing demo checkout via ${provider}...`;
  }

  try {
    const response = await fetch('/api/ev-booking-lives/purchase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        purchaseId: state.evLifePurchase.purchaseId,
        provider
      })
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error || 'Could not restore EV booking lives.');
      error.status = response.status;
      throw error;
    }
    const remaining = Number(result.remaining);
    const replayed = result.purchase?.replayed === true;
    if (
      !Number.isInteger(remaining)
      || remaining < 0
      || remaining > 3
      || (!replayed && remaining !== 3)
      || Number(result.purchase?.livesAdded) !== 3
      || Number(result.purchase?.amount) !== 100
    ) {
      throw new Error('The checkout response did not confirm the expected life balance.');
    }

    state.userProfile.evBookingLivesRemaining = remaining;
    state.userProfile.evBookingLivesMonth = result.month || state.userProfile.evBookingLivesMonth;
    state.userProfile.evBookingCooldownUntil = result.cooldownUntil || null;
    saveLocalDriverProfile(state.userProfile);
    state.evLifePurchase.purchaseId = null;
    state.evLifePurchase.provider = null;
    renderEvBookingLives();

    if (dom.evBookingLifePurchaseFeedback) {
      dom.evBookingLifePurchaseFeedback.className =
        'payment-feedback ev-booking-life-purchase-feedback is-success';
      dom.evBookingLifePurchaseFeedback.textContent = replayed
        ? `This demo purchase was already processed via ${result.purchase.paymentProvider}. Your current balance is ${remaining} of 3 lives; no real funds were collected.`
        : `Demo payment approved via ${result.purchase.paymentProvider}. Three lives restored; no real funds were collected.`;
    }
    logTelemetry(
      'PAYMENT',
      replayed
        ? `Confirmed an existing EV life purchase via ${result.purchase.paymentProvider}; current balance ${remaining}/3 (demo).`
        : `EV booking lives restored via ${result.purchase.paymentProvider}: 3 lives for ৳100 (demo).`
    );
  } catch (error) {
    if (error.status === 409 && state.currentUser) {
      await loadDriverProfile(state.currentUser);
      state.evLifePurchase.purchaseId = null;
      state.evLifePurchase.provider = null;
    }
    if (dom.evBookingLifePurchaseFeedback) {
      dom.evBookingLifePurchaseFeedback.className =
        'payment-feedback ev-booking-life-purchase-feedback is-error';
      dom.evBookingLifePurchaseFeedback.textContent = error.message;
    }
  } finally {
    state.evLifePurchase.isProcessing = false;
    setEvLifePurchaseProcessing(false);
  }
}

function setupTicketPaymentEvents() {
  dom.chooseCashPaymentBtn.addEventListener('click', () => {
    if (state.payment.isProcessing) return;
    state.payment.selectedMethod = 'CASH';
    dom.ticketPaymentFeedback.textContent = '';
    updateTicketPaymentUI(state.activeTicket);
  });

  dom.chooseOnlinePaymentBtn.addEventListener('click', () => {
    if (state.payment.isProcessing) return;
    state.payment.selectedMethod = 'ONLINE';
    dom.ticketPaymentFeedback.textContent = '';
    updateTicketPaymentUI(state.activeTicket);
  });

  dom.confirmCashPaymentBtn.addEventListener('click', () => {
    completeTicketPayment('CASH');
  });

  dom.paymentProviderBtns.forEach(button => {
    button.addEventListener('click', () => {
      completeTicketPayment('ONLINE', button.dataset.paymentProvider);
    });
  });

  dom.paymentBackBtns.forEach(button => {
    button.addEventListener('click', () => {
      if (state.payment.isProcessing) return;
      state.payment.selectedMethod = null;
      dom.ticketPaymentFeedback.textContent = '';
      updateTicketPaymentUI(state.activeTicket);
    });
  });
}

function updateTicketPaymentUI(ticket) {
  if (!ticket) {
    dom.ticketPaymentPanel.hidden = true;
    return;
  }

  if (state.payment.ticketId !== ticket.ticketId) {
    state.payment.ticketId = ticket.ticketId;
    state.payment.selectedMethod = null;
    state.payment.isProcessing = false;
    dom.ticketPaymentFeedback.className = 'payment-feedback';
    dom.ticketPaymentFeedback.textContent = '';
    dom.ticketPaymentReceiptDetails.textContent = '';
  }

  const paymentDue = ticket.status === 'PAYMENT_PENDING';
  const paymentComplete = ticket.status === 'CHECKED_OUT' && ticket.paymentStatus === 'PAID';
  dom.ticketPaymentPanel.hidden = !paymentDue && !paymentComplete;
  if (!paymentDue && !paymentComplete) return;

  dom.ticketPaymentAmount.textContent = `৳${Number(ticket.totalFare || 0).toFixed(2)}`;
  dom.ticketPaymentTitle.textContent = paymentComplete ? 'Payment complete' : 'Payment required';
  dom.ticketPaymentDescription.textContent = paymentComplete
    ? 'Your parking visit is complete. You may now leave the facility.'
    : 'Choose how you would like to pay your final parking fare.';
  dom.paymentMethodChoices.hidden = !paymentDue || Boolean(state.payment.selectedMethod) || state.payment.isProcessing;
  dom.cashPaymentConfirmation.hidden = !paymentDue || state.payment.selectedMethod !== 'CASH';
  dom.onlinePaymentOptions.hidden = !paymentDue || state.payment.selectedMethod !== 'ONLINE';
  dom.ticketPaymentReceipt.hidden = !paymentComplete;

  if (paymentComplete) {
    const methodLabel = ticket.paymentMethod === 'CASH'
      ? 'Cash paid at exit'
      : `Online payment · ${ticket.paymentProvider || 'Demo provider'}`;
    dom.ticketPaymentReceiptDetails.textContent =
      `${methodLabel} · Demo reference ${ticket.transactionId || 'unavailable'}`;
  }

  [
    dom.chooseCashPaymentBtn,
    dom.chooseOnlinePaymentBtn,
    dom.confirmCashPaymentBtn,
    ...dom.paymentProviderBtns
  ].forEach(button => {
    button.disabled = state.payment.isProcessing;
  });
}

async function completeTicketPayment(method, provider = null) {
  const ticket = state.activeTicket;
  if (
    state.currentUser?.role !== 'USER'
    || !ticket
    || ticket.status !== 'PAYMENT_PENDING'
    || state.payment.isProcessing
    || state.payment.selectedMethod !== method
  ) return;
  if (method === 'ONLINE' && !provider) return;

  state.payment.isProcessing = true;
  dom.ticketPaymentFeedback.className = 'payment-feedback is-processing';
  dom.ticketPaymentFeedback.textContent = method === 'CASH'
    ? 'Confirming cash received...'
    : `Connecting securely to the ${provider} demo checkout...`;
  updateTicketPaymentUI(ticket);

  try {
    await new Promise(resolve => setTimeout(resolve, method === 'CASH' ? 650 : 1500));
    if (state.activeTicket?.ticketId !== ticket.ticketId) {
      throw new Error('The active ticket changed before payment could be completed.');
    }

    dom.ticketPaymentFeedback.textContent = 'Finalizing your demo payment...';
    const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, provider })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not complete the payment.');

    Object.assign(ticket, result);
    const localTicket = state.sessions.find(item => item.ticketId === ticket.ticketId);
    if (localTicket) Object.assign(localTicket, result);
    state.payment.selectedMethod = null;
    state.payment.isProcessing = false;
    dom.ticketPaymentFeedback.className = 'payment-feedback is-success';
    dom.ticketPaymentFeedback.textContent = 'Demo payment approved. No real funds were transferred.';
    updateTicketStatusUI(ticket);
    setDriverPassLock(false);
    renderDriverParkingGrid();
    loadDriverHistory(state.currentUser);
    loadServerTickets();
    logTelemetry('PAYMENT', `${method === 'CASH' ? 'Cash' : provider} demo payment completed for ${ticket.ticketId}: ৳${Number(ticket.totalFare).toFixed(2)}.`);
  } catch (error) {
    state.payment.isProcessing = false;
    dom.ticketPaymentFeedback.className = 'payment-feedback is-error';
    dom.ticketPaymentFeedback.textContent = error.message || 'Payment could not be completed. Please try again.';
    updateTicketPaymentUI(ticket);
  }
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
      PAYMENT_PENDING: 'Payment Due',
      CHECKED_OUT: 'Completed & Left'
    }[ticket.status] || ticket.status;

    heading.append(vehicleInfo, statusPill);

    // Timing and Calculations
    const entered = ticket.entryTime ? formatHistoryDate(ticket.entryTime) : 'Not Entered Yet';
    let exited = '—';
    if (ticket.status === 'CHECKED_OUT') {
      exited = ticket.exitTime ? formatHistoryDate(ticket.exitTime) : 'Completed';
    } else if (ticket.status === 'PAYMENT_PENDING') {
      exited = ticket.exitTime ? formatHistoryDate(ticket.exitTime) : 'Awaiting Payment';
    } else if (ticket.status === 'PARKED') {
      exited = '🟢 Still in Bay';
    } else if (ticket.status === 'BOOKED') {
      exited = '🟡 Driving to Bay';
    } else {
      exited = 'Awaiting Entry Gate';
    }

    const billingStartTime = ticket.billingStartTime || ticket.entryTime;
    const billingStartMs = billingStartTime ? new Date(billingStartTime).getTime() : NaN;
    const durationSeconds = ['PAYMENT_PENDING', 'CHECKED_OUT'].includes(ticket.status)
      ? Number(ticket.totalDurationSec || 0)
      : Number.isFinite(billingStartMs)
        ? Math.max(0, Math.floor((Date.now() - billingStartMs) / 1000))
        : 0;
    const durationStr = ticket.entryTime ? formatDuration(durationSeconds) : '—';
    const fare = ['PAYMENT_PENDING', 'CHECKED_OUT'].includes(ticket.status)
      ? Number(ticket.totalFare || 0)
      : Number.isFinite(billingStartMs) && Date.now() >= billingStartMs
        ? calculateParkingFare(durationSeconds)
        : Number(ticket.totalFare || 0);

    // Visit and payment summary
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
    const amountLabel = ticket.status === 'PAYMENT_PENDING' ? 'Amount Due' : 'Total Paid';
    totalDiv.innerHTML = `<dt>${amountLabel}</dt><dd class="history-fare-val">৳${fare.toFixed(2)}</dd>`;

    const paymentDiv = document.createElement('div');
    const paymentLabel = document.createElement('dt');
    paymentLabel.textContent = 'Payment';
    const paymentValue = document.createElement('dd');
    if (ticket.paymentStatus === 'PAID' && ticket.paymentMethod === 'CASH') {
      paymentValue.textContent = 'Cash';
    } else if (ticket.paymentStatus === 'PAID' && ticket.paymentMethod === 'ONLINE') {
      const provider = String(ticket.paymentProvider || '').toUpperCase();
      const cardProviders = {
        VISA: 'Visa',
        MASTERCARD: 'Mastercard',
        AMEX: 'Amex'
      };
      const mobileProviders = {
        BKASH: 'bKash',
        ROCKET: 'Rocket',
        NAGAD: 'Nagad',
        UPAY: 'upay'
      };
      paymentValue.textContent = Object.hasOwn(cardProviders, provider)
        ? `Card (${cardProviders[provider]})`
        : Object.hasOwn(mobileProviders, provider)
          ? `MFS (${mobileProviders[provider]})`
          : 'Online';
    } else if (ticket.paymentStatus === 'PENDING') {
      paymentValue.textContent = 'Pending';
    } else {
      paymentValue.textContent = '—';
    }
    paymentDiv.append(paymentLabel, paymentValue);

    details.append(bayDiv, enterDiv, exitDiv, durationDiv, totalDiv, paymentDiv);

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
    : ticketOrMessage?.status === 'PAYMENT_PENDING'
      ? `Final fare ৳${Number(ticketOrMessage.totalFare || 0).toFixed(2)} is due. Complete payment on your ticket to finish checkout.`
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
      if (dom.ticketCurrentFare) dom.ticketCurrentFare.textContent = '৳0.00';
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
    dom.ticketSessionState.textContent = ticket.isEarlyBooking && ticket.assignedSlot && ticket.reservationExpiresAt
      ? `EV Bay ${ticket.assignedSlot} held until ${new Date(ticket.reservationExpiresAt).toLocaleTimeString()}`
      : 'Awaiting Gate Scan';
  } else if (ticket.status === 'BOOKED') {
    dom.ticketStatusBadge.classList.add('status-booked');
    dom.ticketStatusText.textContent = 'IN-TRANSIT';
    dom.ticketSessionState.textContent = ticket.assignedSlot && ticket.reservationExpiresAt
      ? ticket.isEarlyBooking
        ? `EV Bay ${ticket.assignedSlot} booked · scan QR within 5-minute grace period`
        : `Reserved Bay ${ticket.assignedSlot} · scan QR within 5 minutes`
      : ticket.assignedSlot
        ? `Proceed to Bay ${ticket.assignedSlot}`
        : 'Choose a bay to reserve or scan its QR code';
  } else if (ticket.status === 'PARKED') {
    dom.ticketStatusBadge.classList.add('status-parked');
    dom.ticketStatusText.textContent = 'VEHICLE PARKED';
    dom.ticketSessionState.textContent = `Occupying Bay ${ticket.assignedSlot}`;
  } else if (ticket.status === 'PAYMENT_PENDING') {
    dom.ticketStatusBadge.classList.add('status-payment-pending');
    dom.ticketStatusText.textContent = 'PAYMENT DUE';
    dom.ticketSessionState.textContent = 'Awaiting final payment';
  } else if (ticket.status === 'CHECKED_OUT') {
    dom.ticketStatusText.textContent = 'CHECKED OUT';
    dom.ticketSessionState.textContent = ticket.paymentStatus === 'PENDING'
      ? 'Session Cleared'
      : 'Session Cleared & Paid';
  }

  dom.slotScanEntry.hidden = ticket.status !== 'BOOKED';
  updateTicketPaymentUI(ticket);
  updateTicketMeterUI(ticket);
}

function updateTicketMeterUI(ticket) {
  if (!dom.ticketTimerClock || !dom.ticketCurrentFare) return;
  if (ticket?.status === 'READY' && ticket.isEarlyBooking && ticket.reservationExpiresAt) {
    const expiresAt = new Date(ticket.reservationExpiresAt).getTime();
    const remainingSec = Number.isFinite(expiresAt)
      ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
      : 0;
    dom.ticketDurationLabel.textContent = 'EV ARRIVAL WINDOW';
    dom.ticketTimerClock.textContent = formatDuration(remainingSec);
    dom.ticketFareLabel.textContent = 'CURRENT FARE';
    dom.ticketCurrentFare.textContent = '৳0.00';
    return;
  }

  if (!ticket || ticket.status === 'READY' || !ticket.entryTime) {
    dom.ticketDurationLabel.textContent = 'DURATION';
    dom.ticketTimerClock.textContent = '00:00:00';
    dom.ticketFareLabel.textContent = 'CURRENT FARE';
    dom.ticketCurrentFare.textContent = '৳0.00';
    return;
  }

  if (ticket.status === 'CHECKED_OUT' || ticket.status === 'PAYMENT_PENDING') {
    dom.ticketDurationLabel.textContent = 'BILLABLE TIME';
    dom.ticketTimerClock.textContent = formatDuration(ticket.totalDurationSec || 0);
    dom.ticketFareLabel.textContent = ticket.status === 'PAYMENT_PENDING'
      ? 'AMOUNT DUE'
      : ticket.paymentStatus === 'PENDING' ? 'FINAL FARE' : 'TOTAL PAID';
    dom.ticketCurrentFare.textContent = `৳${Number(ticket.totalFare || 0).toFixed(2)}`;
    return;
  }

  dom.ticketFareLabel.textContent = 'CURRENT FARE';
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
    dom.ticketCurrentFare.textContent = '৳0.00';
    return;
  }

  const elapsedSec = Math.max(0, Math.floor((now - billingStartTime) / 1000));
  dom.ticketDurationLabel.textContent = 'BILLABLE TIME';
  dom.ticketTimerClock.textContent = formatDuration(elapsedSec);

  const currentFare = calculateParkingFare(elapsedSec);
  dom.ticketCurrentFare.textContent = `৳${currentFare.toFixed(2)}`;
}

function setupDriverSlotScannerEvents() {
  dom.openSlotScannerBtn.addEventListener('click', () => {
    openDriverSlotScanner();
  });
  dom.reserveSelectedSlotBtn.addEventListener('click', reserveSelectedBay);
  dom.evBookingPresetBtns.forEach(button => {
    button.addEventListener('click', () => {
      dom.evBookingDuration.value = button.dataset.evBookingMinutes;
      updateSelectedBayActions();
    });
  });
  dom.evBookingDuration.addEventListener('input', updateSelectedBayActions);
  dom.startSlotScanBtn.addEventListener('click', startDriverSlotScanner);
  dom.simulateSelectedSlotBtn.addEventListener('click', async () => {
    const slot = state.slotScanner.selectedSlot;
    if (!slot) return;
    dom.simulateSelectedSlotBtn.disabled = true;
    try {
      await handleDriverSlotQRCode(`P|${slot.level}|${slot.id}`);
    } finally {
      dom.simulateSelectedSlotBtn.disabled = !canScanSelectedBay();
    }
  });
  dom.scanSlotPhotoBtn.addEventListener('click', () => {
    dom.slotQrPhotoInput.value = '';
    dom.slotQrPhotoInput.click();
  });
  dom.slotQrPhotoInput.addEventListener('change', scanDriverSlotPhoto);
  dom.stopSlotScanBtn.addEventListener('click', stopDriverSlotScanner);
  dom.closeSlotScannerBtn.addEventListener('click', async () => {
    await stopDriverSlotScanner();
    dom.slotScanPanel.close();
    state.slotScanner.selectedSlot = null;
  });
  dom.slotScanPanel.addEventListener('cancel', event => {
    event.preventDefault();
    stopDriverSlotScanner().finally(() => {
      state.slotScanner.selectedSlot = null;
      dom.slotScanPanel.close();
    });
  });
  dom.slotScanPanel.addEventListener('click', event => {
    if (event.target === dom.slotScanPanel) {
      stopDriverSlotScanner().finally(() => {
        state.slotScanner.selectedSlot = null;
        dom.slotScanPanel.close();
      });
    }
  });
  dom.closeSlotQrDialog.addEventListener('click', () => dom.slotQrDialog.close());
  dom.slotQrDialog.addEventListener('click', event => {
    if (event.target === dom.slotQrDialog) dom.slotQrDialog.close();
  });
}

function canScanSelectedBay() {
  const selectedSlot = state.slotScanner.selectedSlot;
  const ticket = state.activeTicket;
  return Boolean(
    selectedSlot
    && ticket?.status === 'BOOKED'
    && (!ticket.assignedSlot || ticket.assignedSlot === selectedSlot.id)
  );
}

function updateSelectedBayActions() {
  const selectedSlot = state.slotScanner.selectedSlot;
  const ticket = state.activeTicket;
  const slot = selectedSlot && state.slots.find(item => item.id === selectedSlot.id);
  const isEarlyBookingCandidate = Boolean(
    selectedSlot
    && isEarlyBookingBayCompatible(slot, ticket?.vehicleType)
    && ticket?.status === 'READY'
    && isEvVehicleType(ticket.vehicleType)
    && state.userProfile?.evEarlyBookingEnabled === true
  );
  const earlyBooking = isEarlyBookingCandidate && !ticket.assignedSlot;
  const cooldownUntil = Date.parse(state.userProfile?.evBookingCooldownUntil || '');
  const cooldownRemainingSeconds = Number.isFinite(cooldownUntil)
    ? Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000))
    : 0;
  const coolingDown = cooldownRemainingSeconds > 0;
  const cooldownMinutes = Math.floor(cooldownRemainingSeconds / 60).toString().padStart(2, '0');
  const cooldownSeconds = (cooldownRemainingSeconds % 60).toString().padStart(2, '0');
  const canReserve = Boolean(
    selectedSlot
    && state.currentUser?.role === 'USER'
    && !ticket?.assignedSlot
    && (ticket?.status === 'BOOKED' || earlyBooking)
  );
  const durationMinutes = Number(dom.evBookingDuration.value);
  dom.evBookingDurationField.hidden = !earlyBooking;
  if (dom.slotScanDescription) {
    dom.slotScanDescription.textContent = isEarlyBookingCandidate && coolingDown
      ? `An EV booking timeout put your account on cooldown until ${new Date(cooldownUntil).toLocaleTimeString()}.`
      : isEarlyBookingCandidate
        ? 'Book this EV bay before arrival. Reach it and scan its QR code within your selected window, or you will lose one monthly life.'
        : 'Reserve an open compatible bay for 5 minutes, then scan its QR code to confirm parking. You can also scan an unreserved bay directly.';
  }
  dom.reserveSelectedSlotBtn.hidden = !canReserve;
  dom.reserveSelectedSlotBtn.textContent = earlyBooking
    ? coolingDown
      ? `Book EV bay in ${cooldownMinutes}:${cooldownSeconds}`
      : `Book this EV bay for ${Number.isInteger(durationMinutes) ? durationMinutes : 10} min`
    : 'Reserve this bay for 5 minutes';
  dom.reserveSelectedSlotBtn.disabled = !canReserve
    || !slot
    || !isBayAvailable(slot)
    || getSlotCompatibilityRank(slot, ticket?.vehicleType) === null
    || (earlyBooking && coolingDown)
    || (earlyBooking && (state.userProfile.evBookingLivesRemaining <= 0
      || !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 20));
  dom.simulateSelectedSlotBtn.disabled = !canScanSelectedBay();
}

async function reserveSelectedBay() {
  const selectedSlot = state.slotScanner.selectedSlot;
  const ticket = state.activeTicket;
  const earlyBooking = ticket?.status === 'READY';
  if (
    !selectedSlot
    || !ticket
    || !['READY', 'BOOKED'].includes(ticket.status)
    || ticket.assignedSlot
  ) return;
  const durationMinutes = Number(dom.evBookingDuration.value);
  if (earlyBooking && (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 20)) {
    dom.slotScanFeedback.textContent = 'Enter an arrival window from 1 to 20 minutes.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    dom.evBookingDuration.focus();
    return;
  }
  if (earlyBooking && state.userProfile?.evBookingLivesRemaining <= 0) {
    dom.slotScanFeedback.textContent = 'You have no EV early-booking lives left this month. They reset next month.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }
  const cooldownUntil = Date.parse(state.userProfile?.evBookingCooldownUntil || '');
  if (earlyBooking && Number.isFinite(cooldownUntil) && cooldownUntil > Date.now()) {
    dom.slotScanFeedback.textContent = `An EV booking timeout put your account on cooldown until ${new Date(cooldownUntil).toLocaleTimeString()}.`;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }

  dom.reserveSelectedSlotBtn.disabled = true;
  await stopDriverSlotScanner();
  dom.slotScanFeedback.textContent = earlyBooking
    ? 'Checking bay availability and booking your EV spot...'
    : 'Checking bay availability and creating your five-minute reservation...';
  dom.slotScanFeedback.className = 'slot-scan-feedback';
  try {
    const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.ticketId)}/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotId: selectedSlot.id,
        level: selectedSlot.level,
        earlyBooking,
        durationMinutes: earlyBooking ? durationMinutes : undefined
      })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not reserve this bay.');

    Object.assign(ticket, result);
    const localTicket = state.sessions.find(item => item.ticketId === ticket.ticketId);
    if (localTicket) Object.assign(localTicket, result);
    const slot = state.slots.find(item => item.id === result.assignedSlot);
    if (slot) {
      slot.state = 'BOOKED';
      slot.ticketId = result.ticketId;
      slot.plate = result.plate;
      slot.occupiedSince = result.entryTime;
    }

    displayTicket(ticket);
    renderParkingGrid();
    renderSessionTable();
    updateStatsAndHeader();
    const holdMinutes = earlyBooking ? durationMinutes : 5;
    dom.slotScanTarget.textContent = earlyBooking
      ? `EV Bay ${result.assignedSlot} · Reach it and scan its QR within ${holdMinutes} minutes.`
      : `Reserved Bay ${result.assignedSlot} · Hold expires in 5 minutes. Scan this bay’s QR to confirm parking.`;
    dom.slotScanFeedback.textContent = earlyBooking
      ? `EV Bay ${result.assignedSlot} is booked. Scan your pass at the entry gate, then scan this bay’s QR within ${holdMinutes} minutes.`
      : `Bay ${result.assignedSlot} is reserved for your vehicle. Scan its QR code within 5 minutes to confirm parking.`;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-success';
    dom.reserveSelectedSlotBtn.hidden = true;
    dom.simulateSelectedSlotBtn.disabled = !canScanSelectedBay();
    logTelemetry('DRIVER', earlyBooking
      ? `Ticket ${ticket.ticketId} early-booked EV Bay ${result.assignedSlot} for ${holdMinutes} minutes.`
      : `Ticket ${ticket.ticketId} reserved Bay ${result.assignedSlot} for five minutes.`);
    loadDriverHistory(state.currentUser);
  } catch (error) {
    dom.slotScanFeedback.textContent = error.message;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    if (earlyBooking) await loadDriverProfile(state.currentUser);
    updateSelectedBayActions();
    loadServerTickets();
  }
}

function openDriverSlotScanner(slot = null) {
  state.slotScanner.selectedSlot = slot
    ? { id: slot.id, level: slot.level }
    : null;
  dom.slotScanTarget.hidden = !slot;
  dom.slotScanTarget.textContent = slot ? `Selected bay: ${slot.id} · Deck ${slot.level}` : '';
  updateSelectedBayActions();
  dom.simulateSelectedSlotBtn.disabled = !slot
    || state.currentUser?.role !== 'USER'
    || state.activeTicket?.status !== 'BOOKED'
    || (state.activeTicket?.assignedSlot && state.activeTicket.assignedSlot !== slot.id);
  if (!dom.slotScanPanel.open) dom.slotScanPanel.showModal();
  if (!dom.reserveSelectedSlotBtn.hidden && !dom.reserveSelectedSlotBtn.disabled) {
    dom.slotScanFeedback.textContent = state.activeTicket?.status === 'READY'
      ? `Choose an arrival window from 1 to 20 minutes, then book this EV bay. You have ${state.userProfile.evBookingLivesRemaining} lives remaining this month.`
      : 'Reserve this bay to hold it for 5 minutes, or scan its QR code directly.';
    dom.slotScanFeedback.className = 'slot-scan-feedback';
  } else if (canScanSelectedBay()) {
    dom.slotScanFeedback.textContent = 'Requesting camera access...';
    dom.slotScanFeedback.className = 'slot-scan-feedback';
    startDriverSlotScanner();
  } else {
    dom.slotScanFeedback.textContent = state.activeTicket?.status === 'READY'
      ? 'Early booking is available for a compatible EV bay when enabled in your profile and saved.'
      : 'This bay cannot be booked or scanned for the current pass.';
    dom.slotScanFeedback.className = 'slot-scan-feedback';
  }
}

async function startDriverSlotScanner() {
  const ticket = state.activeTicket;
  if (state.currentUser?.role !== 'USER' || ticket?.status !== 'BOOKED') {
    dom.slotScanFeedback.textContent = 'There is no active ticket waiting for a bay scan.';
    return;
  }
  if (!window.Html5Qrcode) {
    dom.slotScanFeedback.textContent = 'The QR scanner did not load. Check your internet connection and reload.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
    dom.slotScanFeedback.textContent = 'Your browser only allows live camera access on HTTPS (or localhost on this device). Open the HTTPS site and tap “Allow camera & scan”; otherwise enter the bay code below and tap “Simulate scan”.';
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    return;
  }

  dom.startSlotScanBtn.disabled = true;
  dom.slotScanFeedback.textContent = 'Starting camera...';
  dom.slotScanFeedback.className = 'slot-scan-feedback';
  try {
    if (!state.slotScanner.instance) {
      const scannerOptions = window.Html5QrcodeSupportedFormats
        ? { formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE] }
        : {};
      state.slotScanner.instance = new Html5Qrcode('driverSlotReader', scannerOptions);
    }
    const config = {
      fps: 10,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        const size = Math.floor(Math.min(viewfinderWidth, viewfinderHeight) * 0.82);
        return { width: size, height: size };
      },
      aspectRatio: 1,
      disableFlip: false
    };
    let started = false;
    let lastCameraError = null;

    const cameraAttempts = [
      { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      { facingMode: 'environment' }
    ];
    for (const cameraConfig of cameraAttempts) {
      try {
        await state.slotScanner.instance.start(cameraConfig, config, handleDriverSlotQRCode, () => {});
        started = true;
        break;
      } catch (error) {
        lastCameraError = error;
      }
    }

    if (!started) {
      try {
        const cameras = await Html5Qrcode.getCameras();
        const rearCameras = cameras.filter(item => /back|rear|environment|world/i.test(item.label));
        const cameraCandidates = [...rearCameras, ...cameras.filter(item => !rearCameras.includes(item))];
        for (const camera of cameraCandidates) {
          try {
            await state.slotScanner.instance.start(camera.id, config, handleDriverSlotQRCode, () => {});
            started = true;
            break;
          } catch (error) {
            lastCameraError = error;
          }
        }
      } catch (error) {
        lastCameraError = error;
        // Fall through to the generic browser-selected camera.
      }
    }

    if (!started) {
      for (const cameraConfig of [{ facingMode: 'user' }, {}]) {
        try {
          await state.slotScanner.instance.start(cameraConfig, config, handleDriverSlotQRCode, () => {});
          started = true;
          break;
        } catch (error) {
          lastCameraError = error;
        }
      }
    }
    if (!started) throw lastCameraError || new Error('No available camera could be started.');

    state.slotScanner.isScanning = true;
    await optimizeDriverSlotCameraFocus();
    dom.slotScanFeedback.textContent = 'Camera active. Center the bay QR in the guide and hold steady until it scans.';
  } catch (error) {
    const errorName = error?.name || '';
    const errorMessage = error?.message || String(error);
    if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(errorName)
      || /permission|denied|not allowed/i.test(errorMessage)) {
      dom.slotScanFeedback.textContent = 'Camera permission was denied. Allow camera access for this HTTPS site in your browser settings, reload, and try again. Or enter the bay code below and tap “Simulate scan”.';
    } else {
      dom.slotScanFeedback.textContent = `Could not start the camera: ${errorMessage}. Check browser camera permission, or enter the bay code below and tap “Simulate scan”.`;
    }
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
  } finally {
    dom.startSlotScanBtn.disabled = false;
  }
}

async function optimizeDriverSlotCameraFocus() {
  const video = dom.driverSlotReader.querySelector('video');
  const track = video?.srcObject?.getVideoTracks()[0];
  if (!track) return;

  const focusModes = track.getCapabilities?.().focusMode || [];
  if (!focusModes.includes('continuous')) return;

  try {
    await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch (error) {
    console.info('Continuous autofocus is unavailable for the bay scanner:', error);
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

  const selectedSlot = scanner.selectedSlot;
  if (selectedSlot && (
    slotQr.slotId.toUpperCase() !== selectedSlot.id.toUpperCase()
    || Number(slotQr.level) !== Number(selectedSlot.level)
  )) {
    dom.slotScanFeedback.textContent = `That QR code is for Bay ${slotQr.slotId}, not the selected Bay ${selectedSlot.id}.`;
    dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
    scanner.isProcessing = false;
    return;
  }

  const ticket = state.activeTicket;
  if (
    !ticket
    || ticket.status !== 'BOOKED'
    || (ticket.assignedSlot && ticket.assignedSlot !== slotQr.slotId.toUpperCase())
  ) {
    dom.slotScanFeedback.textContent = ticket?.assignedSlot
      ? `Bay ${ticket.assignedSlot} is reserved for this ticket. Scan that bay’s QR code.`
      : 'There is no active ticket waiting for a bay scan.';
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
    if (!result.reservationExpiresAt) delete ticket.reservationExpiresAt;
    const localTicket = state.sessions.find(item => item.ticketId === ticket.ticketId);
    if (localTicket) {
      Object.assign(localTicket, result);
      if (!result.reservationExpiresAt) delete localTicket.reservationExpiresAt;
    }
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
    dom.simulateSelectedSlotBtn.disabled = true;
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
    width: 320,
    height: 320,
    colorDark: '#111a16',
    colorLight: '#ffffff',
    correctLevel: QRCode.CorrectLevel.M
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
          || tickets.find(item => ['BOOKED', 'PARKED', 'PAYMENT_PENDING'].includes(item.status));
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
  if (['BOOKED', 'PARKED', 'PAYMENT_PENDING', 'CHECKED_OUT'].includes(ticketStatus)) return 'exit';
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
  const reservationExpiry = new Date(ticket.reservationExpiresAt).getTime();
  const hasActiveEarlyReservation = Boolean(
    ticket.isEarlyBooking
    && ticket.assignedSlot
    && Number.isFinite(reservationExpiry)
    && reservationExpiry > Date.now()
  );
  const reservedBay = hasActiveEarlyReservation
    ? state.slots.find(slot => slot.id === ticket.assignedSlot)
    : null;
  if (
    hasActiveEarlyReservation
    && (!reservedBay || reservedBay.sensorStatus !== 'FUNCTIONING' || reservedBay.adminClosed)
  ) {
    showScanFeedback('error', 'Reserved EV Bay Unavailable', 'The reserved charging bay is currently unavailable. Please contact the parking attendant.');
    return false;
  }
  if (!hasActiveEarlyReservation && !compatibleSlots.length) {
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
    assignedSlot: hasActiveEarlyReservation ? ticket.assignedSlot : null,
    status: 'BOOKED',
    entryTime: entryTime.toISOString(),
    graceExpiryTime: graceExpiryTime.toISOString(),
    billingStartTime: graceExpiryTime.toISOString(),
    ...(hasActiveEarlyReservation
      ? {
        reservationExpiresAt: graceExpiryTime.toISOString(),
        evBookingStatus: 'ARRIVED'
      }
      : {})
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
    hasActiveEarlyReservation ? 'Access Granted · EV Bay Reserved' : 'Access Granted · Choose Your Bay',
    hasActiveEarlyReservation
      ? `Welcome ${ticket.plate}! Proceed to EV Bay ${ticket.assignedSlot} and scan its QR code within 5 minutes.`
      : `Welcome ${ticket.plate}! Park in an available compatible bay and scan its QR code within 5 minutes.`
  );

  logTelemetry('GATE_ENTRY', hasActiveEarlyReservation
    ? `Validated ${ticket.ticketId} with early EV Bay ${ticket.assignedSlot} booking. Barrier Arm Raised.`
    : `Validated ${ticket.ticketId}. Five-minute bay scan grace started. Barrier Arm Raised.`);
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
  if (ticket.status === 'PAYMENT_PENDING') {
    showScanFeedback('info', 'Payment Required', `Ticket ${ticket.ticketId} is waiting for the driver to complete payment before the exit barrier opens.`);
    return false;
  }

  const exitTime = new Date().toISOString();
  const billingStartTime = ticket.billingStartTime || ticket.entryTime;
  const billingStartMs = billingStartTime ? new Date(billingStartTime).getTime() : NaN;
  const exitTimeMs = new Date(exitTime).getTime();
  const durationSec = Number.isFinite(billingStartMs)
    ? Math.max(0, Math.floor((exitTimeMs - billingStartMs) / 1000))
    : 0;
  const fare = Number.isFinite(billingStartMs) && exitTimeMs >= billingStartMs
    ? calculateParkingFare(durationSec)
    : 0;
  try {
    Object.assign(ticket, await updateRemoteTicket({
      ...ticket,
      exitTime,
      status: 'PAYMENT_PENDING',
      paymentStatus: 'PENDING',
      totalDurationSec: durationSec,
      totalFare: fare
    }));
    const localTicket = state.sessions.find(item => item.ticketId === ticket.ticketId);
    if (localTicket) Object.assign(localTicket, ticket);
  } catch (error) {
    showScanFeedback('error', 'Final Scan Not Saved', `The ticket server could not confirm the final scan. ${error.message}`);
    return false;
  }

  if (ticket.assignedSlot) {
    const releasedSlot = state.slots.find(slot => slot.id === ticket.assignedSlot);
    if (releasedSlot) {
      releasedSlot.state = isBayAvailableAfterRelease(releasedSlot) ? 'AVAILABLE' : 'OUT_OF_SERVICE';
      releasedSlot.ticketId = null;
      releasedSlot.plate = null;
      releasedSlot.occupiedSince = null;
    }
  }

  updateTicketStatusUI(ticket);
  renderParkingGrid();
  renderSessionTable();
  updateStatsAndHeader();

  showScanFeedback(
    'success',
    `Final Scan Complete • Payment Due: ৳${fare.toFixed(2)}`,
    `Vehicle ${ticket.plate} is awaiting payment. The exit barrier will open after the driver completes payment in their ticket.`
  );

  logTelemetry('GATE_EXIT', `Final scan recorded for ${ticket.ticketId} [${ticket.plate}]. Payment due: ৳${fare.toFixed(2)}.`);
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
  const assignedTicket = state.activeTicket?.ticketId === slot.ticketId
    ? state.activeTicket
    : state.sessions.find(item => item.ticketId === slot.ticketId);
  const isEarlyBookingHold = Boolean(
    slot.state === 'BOOKED'
    && assignedTicket?.status === 'READY'
    && assignedTicket.isEarlyBooking
  );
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
      ? isMySpot
        ? isEarlyBookingHold ? 'YOUR EV BOOKING' : 'YOUR ASSIGNED SPOT'
        : slot.state === 'BOOKED' ? 'IN-TRANSIT' : 'OCCUPIED'
      : slot.plate || (slot.state === 'BOOKED' ? 'IN-TRANSIT' : 'OCCUPIED');
    subText = isEarlyBookingHold
      ? 'Early EV booking'
      : isMySpot ? activeStatus === 'PARKED' ? 'Parked' : 'Drive in' : slot.state === 'BOOKED' ? 'In-transit' : 'Occupied';
    bayLabel = slot.state === 'BOOKED' ? 'Reserved' : 'Occupied';
  } else if (slot.state === 'OUT_OF_SERVICE') {
    icon = '⚠️';
    plateDisplay = slot.sensorStatus !== 'FUNCTIONING' ? 'SENSOR OFFLINE' : 'CLOSED BY ADMIN';
    subText = 'Closed';
    bayLabel = 'Closed';
  }

  const eligibilityLabels = {
    Sedan: 'SEDAN',
    SUV: 'SUV',
    'Sedan/SUV': 'SEDAN/SUV',
    'EV Sedan': 'EV SEDAN',
    'EV SUV': 'EV SUV',
    'EV Sedan/SUV': 'EV SEDAN/SUV',
    Motorcycle: 'MOTORCYCLE',
    'EV Motorcycle': 'EV MOTORCYCLE'
  };
  const eligibilityLabel = eligibilityLabels[slot.type] || 'BAY';
  const eligibilityClass = `bay-eligibility-tag${slot.type.startsWith('EV ') ? ' bay-eligibility-tag-ev' : ''}`;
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
  const selectBay = () => {
    if (isDriver) {
      openDriverSlotScanner(slot);
      logTelemetry('DRIVER', isMySpot
        ? `Opened bay scanner for assigned Bay ${slot.id}. Status: ${activeStatus}.`
        : `Opened bay scanner for Bay ${slot.id}. Status: ${slot.state} (${slot.type}).`);
    } else {
      showSlotQRCode(slot);
    }
  };
  slotEl.addEventListener('click', selectBay);
  slotEl.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectBay();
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
  const isSpotAssigned = Boolean(isTicketActive && state.activeTicket?.assignedSlot);
  const assignedSlotId = isSpotAssigned ? state.activeTicket.assignedSlot : null;

  // Update Driver Map Header Status Banner
  if (dom.userAssignedSpotText && dom.userAssignedSpotBox) {
    if (isSpotAssigned && assignedSlotId) {
      dom.userAssignedSpotBox.classList.add('has-active-pass');
      const statusDesc = activeStatus === 'PARKED'
        ? 'Parked & Active'
        : state.activeTicket.isEarlyBooking && activeStatus === 'READY' && state.activeTicket.reservationExpiresAt
          ? `EV booking · arrive by ${new Date(state.activeTicket.reservationExpiresAt).toLocaleTimeString()}`
        : state.activeTicket.isEarlyBooking && activeStatus === 'BOOKED'
          ? 'EV bay held · scan QR within 5-minute grace'
        : state.activeTicket.reservationExpiresAt
          ? `Reserved · Scan bay QR within ${state.activeTicket.earlyBookingMinutes || 5} minutes`
          : 'Gate Cleared · Choose a bay to reserve or scan';
      dom.userAssignedSpotText.innerHTML = `<span class="my-slot-callout">Bay ${assignedSlotId}</span> <span class="my-slot-sub">(${statusDesc})</span>`;
    } else if (isTicketActive) {
      dom.userAssignedSpotBox.classList.remove('has-active-pass');
      dom.userAssignedSpotText.textContent = activeStatus === 'BOOKED'
        ? 'Select an open compatible bay to reserve before scanning its QR.'
        : state.userProfile?.evEarlyBookingEnabled === true && isEvVehicleType(state.activeTicket?.vehicleType)
          ? 'Choose an EV bay compatible with your vehicle to book before arrival.'
          : 'Assigned after entry scan';
    } else if (activeStatus === 'CHECKED_OUT') {
      dom.userAssignedSpotBox.classList.remove('has-active-pass');
      dom.userAssignedSpotText.textContent = 'Completed (Discharged)';
    } else if (activeStatus === 'PAYMENT_PENDING') {
      dom.userAssignedSpotBox.classList.remove('has-active-pass');
      dom.userAssignedSpotText.textContent = 'Payment due to complete checkout';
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
  const compatibleVehicles = {
    Sedan: ['Sedan'],
    SUV: ['SUV'],
    'Sedan/SUV': ['Sedan', 'SUV'],
    'EV Sedan': ['EV Sedan'],
    'EV SUV': ['EV SUV'],
    'EV Sedan/SUV': ['EV Sedan', 'EV SUV'],
    Motorcycle: ['Motorcycle', 'EV Motorcycle'],
    'EV Motorcycle': ['EV Motorcycle']
  };
  return compatibleVehicles[slot.type]?.includes(vehicle) ? 0 : null;
}

function isEarlyBookingBayCompatible(slot, vehicleType) {
  const vehicle = normalizeVehicleType(vehicleType);
  const earlyBookingVehicles = {
    'EV Sedan': ['EV Sedan'],
    'EV SUV': ['EV SUV'],
    'EV Sedan/SUV': ['EV Sedan', 'EV SUV'],
    'EV Motorcycle': ['EV Motorcycle']
  };
  return earlyBookingVehicles[slot?.type]?.includes(vehicle) || false;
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
    title.textContent = `${slot.id}${slot.type.startsWith('EV ') ? ' · EV' : ''}`;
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
    ticketListSyncWarningShown = false;

    // Reset all slots to default state before applying currently active tickets
    state.slots.forEach(slot => {
      slot.state = isBayAvailableAfterRelease(slot) ? 'AVAILABLE' : 'OUT_OF_SERVICE';
      slot.ticketId = null;
      slot.plate = null;
      slot.occupiedSince = null;
    });

    tickets.forEach(ticket => {
      const activeEarlyBooking = ticket.status === 'READY'
        && ticket.isEarlyBooking
        && new Date(ticket.reservationExpiresAt).getTime() > Date.now();
      if (!['BOOKED', 'PARKED'].includes(ticket.status) && !activeEarlyBooking) return;
      if (!ticket.assignedSlot) return;
      const slot = state.slots.find(item => item.id === ticket.assignedSlot);
      if (!slot) return;
      slot.state = ticket.status === 'PARKED' ? 'PARKED' : 'BOOKED';
      slot.ticketId = ticket.ticketId;
      slot.plate = ticket.plate;
      slot.occupiedSince = ticket.parkedAt || ticket.entryTime;
    });

    if (state.currentUser?.role === 'ADMIN') {
      const previousPaymentPendingIds = new Set(
        state.sessions.filter(ticket => ticket.status === 'PAYMENT_PENDING').map(ticket => ticket.ticketId)
      );
      const previousAssignments = state.sessions
        .filter(ticket => ['BOOKED', 'PARKED'].includes(ticket.status) || (ticket.status === 'READY' && ticket.isEarlyBooking))
        .map(ticket => `${ticket.ticketId}:${ticket.assignedSlot}:${ticket.status}`)
        .sort()
        .join('|');
      const nextAssignments = tickets
        .filter(ticket => ['BOOKED', 'PARKED'].includes(ticket.status) || (ticket.status === 'READY' && ticket.isEarlyBooking))
        .map(ticket => `${ticket.ticketId}:${ticket.assignedSlot}:${ticket.status}`)
        .sort()
        .join('|');
      state.sessions = tickets;
      tickets.forEach(ticket => {
        if (
          previousPaymentPendingIds.has(ticket.ticketId)
          && ticket.status === 'CHECKED_OUT'
          && ticket.paymentStatus === 'PAID'
        ) {
          logTelemetry('GATE_EXIT', `Payment confirmed for ${ticket.ticketId}. Opening exit barrier.`);
          triggerBarrierGate(true, `Paid exit: ${ticket.plate}`);
          showScanFeedback(
            'success',
            'Payment Received · Exit Cleared',
            `${ticket.plate} has completed payment. The exit barrier is now open.`
          );
        }
      });
      renderParkingGrid();
      renderSensorHealth();
      renderSessionTable();
      if (previousAssignments !== nextAssignments) renderFacilityLayoutSummary();
      updateStatsAndHeader();
      loadAdminRevenueReport();
    } else {
      renderDriverParkingGrid();
      if (dom.slotScanPanel.open) updateSelectedBayActions();
    }
  } catch (error) {
    if (!ticketListSyncWarningShown) {
      console.warn('Could not load server tickets:', error);
      logTelemetry('WARN', `Ticket list sync failed: ${error.message}`);
      ticketListSyncWarningShown = true;
    }
  }
}

async function loadAdminRevenueReport(force = false) {
  if (state.currentUser?.role !== 'ADMIN' || revenueReportSyncInFlight) return;
  const now = Date.now();
  if (!force && now - revenueReportLastAttemptAt < 15000) return;
  revenueReportSyncInFlight = true;
  revenueReportLastAttemptAt = now;
  const reportIsVisible = document.getElementById('revenue-detail-view')?.classList.contains('active');
  if (reportIsVisible) {
    setRevenueReportFeedback(state.revenueReport ? 'Refreshing revenue records…' : 'Loading revenue records…');
  }

  try {
    const response = await fetch('/api/admin/revenue', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load the revenue report.');
    if (state.currentUser?.role !== 'ADMIN') return;
    if (
      !result
      || !result.totals
      || !Array.isArray(result.entries)
      || !Array.isArray(result.monthly)
      || !Number.isFinite(Number(result.totals.total))
      || !Number.isFinite(Number(result.totals.parking))
      || !Number.isFinite(Number(result.totals.evLifeTopups))
      || !result.monthly.every(month =>
        /^\d{4}-\d{2}$/.test(month.month)
        && Number.isFinite(Number(month.parking))
        && Number.isFinite(Number(month.evLifeTopups))
      )
      || !result.entries.every(entry =>
        ['PARKING', 'EV_LIFE_TOP_UP'].includes(entry.source)
        && Number.isFinite(Number(entry.amount))
      )
    ) {
      throw new Error('The server returned an invalid revenue report.');
    }

    state.revenueReport = result;
    state.totalRevenue = Number(result.totals.total);
    updateStatsAndHeader();
    renderAdminRevenueReport(result);
    if (document.getElementById('revenue-detail-view')?.classList.contains('active')) {
      setRevenueReportFeedback('');
    }
  } catch (error) {
    console.warn('Could not load admin revenue report:', error);
    if (document.getElementById('revenue-detail-view')?.classList.contains('active')) {
      setRevenueReportFeedback(`Could not load revenue records: ${error.message}`);
    }
  } finally {
    revenueReportSyncInFlight = false;
  }
}

function setRevenueReportFeedback(message) {
  if (!dom.revenueReportFeedback) return;
  dom.revenueReportFeedback.textContent = message;
  dom.revenueReportFeedback.hidden = !message;
}

function formatRevenueCurrency(value) {
  const amount = Number(value);
  return `৳${(Number.isFinite(amount) ? amount : 0).toFixed(2)}`;
}

function createRevenueSvgElement(name, attributes = {}) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', name);
  Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, value));
  return element;
}

function revenuePieSlicePath(center, radius, startAngle, endAngle) {
  const startX = center + radius * Math.cos(startAngle);
  const startY = center + radius * Math.sin(startAngle);
  const endX = center + radius * Math.cos(endAngle);
  const endY = center + radius * Math.sin(endAngle);
  const largeArc = endAngle - startAngle > Math.PI ? 1 : 0;
  return `M ${center} ${center} L ${startX} ${startY} A ${radius} ${radius} 0 ${largeArc} 1 ${endX} ${endY} Z`;
}

function renderRevenuePieChart(totals) {
  if (!dom.revenuePieChart || !dom.revenuePieLegend) return;
  const slices = [
    { key: 'parking', label: 'Parking revenue', amount: Math.max(0, Number(totals.parking) || 0), color: '#286747', className: '' },
    { key: 'evLifeTopups', label: 'Reserve Subscription(EV)', amount: Math.max(0, Number(totals.evLifeTopups) || 0), color: '#d97706', className: 'revenue-legend-life' }
  ];
  const total = slices.reduce((sum, slice) => sum + slice.amount, 0);
  const svg = createRevenueSvgElement('svg', {
    viewBox: '0 0 220 220',
    role: 'img',
    'aria-label': `Revenue by source. Parking ${formatRevenueCurrency(slices[0].amount)}, Reserve Subscription(EV) ${formatRevenueCurrency(slices[1].amount)}.`
  });
  const title = createRevenueSvgElement('title');
  title.textContent = 'Revenue by source';
  svg.appendChild(title);

  const activeSlices = slices.filter(slice => slice.amount > 0);
  if (activeSlices.length === 0) {
    svg.appendChild(createRevenueSvgElement('circle', {
      cx: '110', cy: '110', r: '100', fill: '#9aa5a0'
    }));
  } else if (activeSlices.length === 1) {
    svg.appendChild(createRevenueSvgElement('circle', {
      cx: '110', cy: '110', r: '100', fill: activeSlices[0].color
    }));
  } else {
    let startAngle = -Math.PI / 2;
    activeSlices.forEach(slice => {
      const endAngle = startAngle + (slice.amount / total) * Math.PI * 2;
      svg.appendChild(createRevenueSvgElement('path', {
        d: revenuePieSlicePath(110, 100, startAngle, endAngle),
        fill: slice.color
      }));
      startAngle = endAngle;
    });
  }
  dom.revenuePieChart.replaceChildren(svg);

  const legend = document.createDocumentFragment();
  slices.forEach(slice => {
    const percentage = total > 0 ? (slice.amount / total * 100).toFixed(1) : '0.0';
    const item = document.createElement('div');
    item.className = 'revenue-pie-legend-item';
    const swatch = document.createElement('i');
    swatch.className = slice.className;
    const text = document.createElement('span');
    const amount = document.createElement('strong');
    amount.textContent = formatRevenueCurrency(slice.amount);
    const share = document.createElement('small');
    share.textContent = `${percentage}% of recorded revenue`;
    text.append(amount, share);
    item.append(swatch, text);
    legend.appendChild(item);
  });
  dom.revenuePieLegend.replaceChildren(legend);
}

function formatRevenueAxis(value) {
  if (value >= 1000000) return `৳${(value / 1000000).toFixed(1)}m`;
  if (value >= 1000) return `৳${(value / 1000).toFixed(0)}k`;
  return `৳${Math.round(value)}`;
}

function renderRevenueMonthlyChart(monthly) {
  if (!dom.revenueMonthlyChart) return;
  const width = 780;
  const height = 300;
  const margin = { top: 16, right: 12, bottom: 46, left: 68 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const baseline = margin.top + plotHeight;
  const months = monthly.map(month => ({
    ...month,
    parking: Math.max(0, Number(month.parking) || 0),
    evLifeTopups: Math.max(0, Number(month.evLifeTopups) || 0)
  }));
  const maximum = Math.max(0, ...months.map(month => month.parking + month.evLifeTopups)) || 1;
  const svg = createRevenueSvgElement('svg', {
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': 'Stacked monthly revenue graph for parking and Reserve Subscription(EV) over the last 12 months.'
  });
  const title = createRevenueSvgElement('title');
  title.textContent = 'Monthly revenue for the last 12 months';
  svg.appendChild(title);

  for (let tick = 0; tick <= 4; tick += 1) {
    const fraction = tick / 4;
    const y = baseline - fraction * plotHeight;
    const value = maximum * fraction;
    svg.appendChild(createRevenueSvgElement('line', {
      x1: margin.left,
      y1: y,
      x2: width - margin.right,
      y2: y,
      class: 'revenue-chart-gridline'
    }));
    const label = createRevenueSvgElement('text', {
      x: margin.left - 8,
      y: y + 4,
      'text-anchor': 'end',
      class: 'revenue-chart-axis-label'
    });
    label.textContent = formatRevenueAxis(value);
    svg.appendChild(label);
  }

  const slotWidth = plotWidth / Math.max(months.length, 1);
  const barWidth = Math.min(28, slotWidth * 0.62);
  months.forEach((month, index) => {
    const x = margin.left + index * slotWidth + (slotWidth - barWidth) / 2;
    const parkingHeight = month.parking / maximum * plotHeight;
    const lifeHeight = month.evLifeTopups / maximum * plotHeight;
    const monthLabelDate = new Date(`${month.month}-01T00:00:00Z`);
    const monthLabel = Number.isFinite(monthLabelDate.getTime())
      ? new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' }).format(monthLabelDate)
      : month.month;

    if (parkingHeight > 0) {
      const parkingBar = createRevenueSvgElement('rect', {
        x,
        y: baseline - parkingHeight,
        width: barWidth,
        height: parkingHeight,
        rx: 2,
        fill: '#286747'
      });
      const barTitle = createRevenueSvgElement('title');
      barTitle.textContent = `${month.month} parking: ${formatRevenueCurrency(month.parking)}`;
      parkingBar.appendChild(barTitle);
      svg.appendChild(parkingBar);
    }
    if (lifeHeight > 0) {
      const lifeBar = createRevenueSvgElement('rect', {
        x,
        y: baseline - parkingHeight - lifeHeight,
        width: barWidth,
        height: lifeHeight,
        rx: 2,
        fill: '#d97706'
      });
      const barTitle = createRevenueSvgElement('title');
      barTitle.textContent = `${month.month} Reserve Subscription(EV): ${formatRevenueCurrency(month.evLifeTopups)}`;
      lifeBar.appendChild(barTitle);
      svg.appendChild(lifeBar);
    }

    const label = createRevenueSvgElement('text', {
      x: x + barWidth / 2,
      y: baseline + 21,
      'text-anchor': 'middle',
      class: 'revenue-chart-axis-label'
    });
    label.textContent = monthLabel;
    svg.appendChild(label);
  });
  dom.revenueMonthlyChart.replaceChildren(svg);
}

function renderAdminRevenueReport(report) {
  const totals = report.totals;
  if (dom.revenueParkingTotal) dom.revenueParkingTotal.textContent = formatRevenueCurrency(totals.parking);
  if (dom.revenueLifeTopUpTotal) dom.revenueLifeTopUpTotal.textContent = formatRevenueCurrency(totals.evLifeTopups);
  if (dom.revenueGrandTotal) dom.revenueGrandTotal.textContent = formatRevenueCurrency(totals.total);
  if (dom.revenueReportUpdatedAt) {
    dom.revenueReportUpdatedAt.textContent = `Updated ${new Date().toLocaleString()}`;
  }
  if (dom.revenueTransactionCount) {
    dom.revenueTransactionCount.textContent =
      `${report.entries.length} paid transaction${report.entries.length === 1 ? '' : 's'} recorded`;
  }
  renderRevenuePieChart(totals);
  renderRevenueMonthlyChart(report.monthly);

  if (!dom.revenueTransactionsBody) return;
  const rows = document.createDocumentFragment();
  if (!report.entries.length) {
    const row = document.createElement('tr');
    const emptyCell = document.createElement('td');
    emptyCell.colSpan = 6;
    emptyCell.className = 'parking-search-empty';
    emptyCell.textContent = 'No paid parking or Reserve Subscription(EV) transactions have been recorded.';
    row.appendChild(emptyCell);
    rows.appendChild(row);
  } else {
    report.entries.forEach(entry => {
      const row = document.createElement('tr');
      const values = [
        entry.paidAt ? new Date(entry.paidAt).toLocaleString() : 'Date unavailable',
        entry.source === 'EV_LIFE_TOP_UP'
          ? `Reserve Subscription(EV) · ${Number(entry.livesAdded) || 3} lives`
          : 'Parking revenue',
        entry.referenceId || '—',
        [entry.paymentProvider, entry.paymentMethod].filter(Boolean).join(' · ') || '—',
        entry.transactionId || '—',
        formatRevenueCurrency(entry.amount)
      ];
      values.forEach((value, index) => {
        const cell = document.createElement('td');
        cell.textContent = value;
        if (index === values.length - 1) cell.className = 'revenue-amount-cell';
        row.appendChild(cell);
      });
      rows.appendChild(row);
    });
  }
  dom.revenueTransactionsBody.replaceChildren(rows);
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
    const reservationExpired = Boolean(
      state.activeTicket.reservationExpiresAt && !remoteTicket.reservationExpiresAt
    );
    const earlyReservationExpired = reservationExpired && state.activeTicket.isEarlyBooking;
    if (reservationExpired) {
      delete state.activeTicket.assignedSlot;
      delete state.activeTicket.reservationExpiresAt;
    }
    Object.assign(state.activeTicket, remoteTicket);
    const localTicket = state.sessions.find(ticket => ticket.ticketId === remoteTicket.ticketId);
    if (localTicket) {
      if (localTicket.reservationExpiresAt && !remoteTicket.reservationExpiresAt) {
        delete localTicket.assignedSlot;
        delete localTicket.reservationExpiresAt;
      }
      Object.assign(localTicket, remoteTicket);
    }
    else state.sessions.unshift(state.activeTicket);

    updateTicketStatusUI(state.activeTicket);
    dom.ticketSlot.textContent = remoteTicket.assignedSlot
      ? `Bay ${remoteTicket.assignedSlot}`
      : remoteTicket.status === 'BOOKED' ? 'SCAN BAY QR' : 'PENDING ENTRY SCAN';

    if (remoteTicket.status === 'CHECKED_OUT') {
      dom.ticketTimerClock.textContent = formatDuration(remoteTicket.totalDurationSec);
      dom.ticketCurrentFare.textContent = `৳${Number(remoteTicket.totalFare).toFixed(2)}`;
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
    if (earlyReservationExpired) await loadDriverProfile(state.currentUser);

    renderDriverParkingGrid();
    if (dom.slotScanPanel.open) {
      updateSelectedBayActions();
      if (reservationExpired) {
        dom.slotScanFeedback.textContent = 'Your five-minute bay reservation expired. Choose another available bay or scan an open bay.';
        dom.slotScanFeedback.className = 'slot-scan-feedback is-error';
        loadServerTickets();
      }
    }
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
  renderEvBookingLives();
  if (dom.slotScanPanel.open) updateSelectedBayActions();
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
function calculateParkingFare(durationSeconds) {
  const hourlyRate = Number(state.pricing.hourlyRate);
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0 || !Number.isFinite(hourlyRate) || hourlyRate <= 0) {
    return 0;
  }
  return Math.max(hourlyRate, +((durationSeconds / 3600) * hourlyRate).toFixed(2));
}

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
    let costStr = `৳${session.totalFare.toFixed(2)}`;

    const billingStartTime = session.billingStartTime || session.entryTime;
    if (billingStartTime) {
      const billingStartMs = new Date(billingStartTime).getTime();
      if (['PAYMENT_PENDING', 'CHECKED_OUT'].includes(session.status)) {
        durationStr = formatDuration(session.totalDurationSec);
        costStr = `৳${Number(session.totalFare || 0).toFixed(2)}`;
      } else if (Number.isFinite(billingStartMs)) {
        const billableStarted = now.getTime() >= billingStartMs;
        const sec = billableStarted
          ? Math.max(0, Math.floor((now.getTime() - billingStartMs) / 1000))
          : 0;
        durationStr = formatDuration(sec);
        const liveCost = billableStarted ? calculateParkingFare(sec) : 0;
        costStr = `৳${liveCost.toFixed(2)}`;
      }
    }

    let statusPill = 'READY';
    let pillColor = 'var(--text-muted)';
    if (session.status === 'READY') { statusPill = 'ISSUED'; pillColor = 'var(--brand-primary)'; }
    if (session.status === 'BOOKED') { statusPill = 'IN-TRANSIT'; pillColor = 'var(--state-transit)'; }
    if (session.status === 'PARKED') { statusPill = 'PARKED'; pillColor = 'var(--state-parked)'; }
    if (session.status === 'PAYMENT_PENDING') { statusPill = 'PAYMENT DUE'; pillColor = 'var(--state-transit)'; }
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
        ${session.status === 'PAYMENT_PENDING'
          ? `<span style="color: var(--state-transit); font-size:0.75rem; font-family: var(--font-mono);">Awaiting payment</span>`
          : session.status !== 'CHECKED_OUT' && session.status !== 'READY' ?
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
  dom.statRevenue.textContent = state.revenueReport
    ? formatRevenueCurrency(state.totalRevenue)
    : '—';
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

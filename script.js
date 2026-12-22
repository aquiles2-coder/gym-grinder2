let db, auth, currentUser = null;
let currentUserData = null;         // in-memory cache of the current user's Firestore document
let workoutListenerAttached = false;
let tabsListenerAttached = false;
let lastLoggedSet = null; // stores the most recent workout set so we can undo it
let lastLoggedCardio = null; // stores the most recent cardio session so we can undo it

// Train Builder / Pre-prepared Trains state
let editingTrainId = null;          // null = creating new, string = editing existing
let currentTrainSession = null;     // the train object currently being performed
let allTrainsCache = [];            // cached trains for body-part filtering
let selectedBodyFilter = null;      // currently selected body part on Trains tab
let copyTrainsCache = [];           // all trains available for "Copy existing train"
let selectedCopyTrainId = null;     // train id selected in the copy searchable select
let trainsCacheTime = 0;            // timestamp of last successful trains fetch
let trainsDirty = true;             // true after create / edit / delete of a train
const TRAINS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const MAX_TRAINS_PER_PLAYER = 6;
const MIN_EXERCISES_PER_TRAIN = 3;
const MAX_EXERCISES_PER_TRAIN = 10;
const MAX_HISTORY_SETS = 30;        // keep only the newest N sets in History

// ─── Single active login (one device / browser at a time) ───
const SESSION_STORAGE_KEY = 'gg_activeSessionId';
let sessionUnsub = null;            // unsubscribe for the session listener
let pendingNewSession = false;      // true after an explicit Login click
let kickedByOtherSession = false;   // true when this device was kicked out

// ─── Custom Modal System (replaces alert / confirm / prompt) ───
let _modalResolve = null;

function _getModalEls() {
  return {
    overlay: document.getElementById('modal-overlay'),
    title: document.getElementById('modal-title'),
    body: document.getElementById('modal-body'),
    okBtn: document.getElementById('modal-ok'),
    cancelBtn: document.getElementById('modal-cancel')
  };
}

function _closeModal(result) {
  const { overlay, okBtn, cancelBtn } = _getModalEls();
  if (!overlay) return;
  overlay.style.display = 'none';
  overlay.setAttribute('aria-hidden', 'true');
  // Clear listeners by cloning buttons
  const newOk = okBtn.cloneNode(true);
  okBtn.parentNode.replaceChild(newOk, okBtn);
  const newCancel = cancelBtn.cloneNode(true);
  cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
  if (_modalResolve) {
    const resolve = _modalResolve;
    _modalResolve = null;
    resolve(result);
  }
}

/**
 * Core modal. Returns a Promise.
 * options = {
 *   type: 'alert' | 'confirm' | 'form',
 *   title: string,
 *   message: string (for alert/confirm),
 *   fields: [{ id, label, type, placeholder, value? }] (for form),
 *   okText: string,
 *   cancelText: string
 * }
 * Resolves: undefined (alert), true/false (confirm), object|null (form)
 */
function showModal(options = {}) {
  return new Promise((resolve) => {
    const { overlay, title, body, okBtn, cancelBtn } = _getModalEls();
    if (!overlay) {
      // Fallback if modal HTML is missing
      if (options.type === 'confirm') resolve(window.confirm(options.message || ''));
      else if (options.type === 'form') resolve(null);
      else { window.alert(options.message || ''); resolve(); }
      return;
    }

    _modalResolve = resolve;

    title.textContent = options.title || 'Gym Grinder';
    okBtn.textContent = options.okText || 'OK';
    cancelBtn.textContent = options.cancelText || 'Cancel';

    // Build body
    body.innerHTML = '';
    if (options.type === 'form' && Array.isArray(options.fields)) {
      const form = document.createElement('div');
      form.className = 'modal-form';
      options.fields.forEach(f => {
        if (f.type === 'checkbox') {
          const row = document.createElement('label');
          row.className = 'modal-check-row';
          row.htmlFor = 'modal-field-' + f.id;
          const input = document.createElement('input');
          input.id = 'modal-field-' + f.id;
          input.type = 'checkbox';
          input.checked = !!f.checked;
          const text = document.createElement('span');
          if (f.htmlLabel) text.innerHTML = f.htmlLabel;
          else text.textContent = f.label || f.id;
          row.appendChild(input);
          row.appendChild(text);
          form.appendChild(row);
          return;
        }
        const label = document.createElement('label');
        label.htmlFor = 'modal-field-' + f.id;
        label.textContent = f.label || f.id;
        const input = document.createElement('input');
        input.id = 'modal-field-' + f.id;
        input.type = f.type || 'text';
        input.placeholder = f.placeholder || '';
        if (f.value != null) input.value = f.value;
        input.autocomplete = f.type === 'password' ? 'current-password' : 'off';
        form.appendChild(label);
        form.appendChild(input);
      });
      const err = document.createElement('div');
      err.className = 'modal-error';
      err.id = 'modal-form-error';
      form.appendChild(err);
      body.appendChild(form);
    } else {
      // alert / confirm – support multi-line
      body.textContent = options.message || '';
    }

    // Show / hide cancel
    if (options.type === 'alert') {
      cancelBtn.style.display = 'none';
    } else {
      cancelBtn.style.display = 'inline-block';
    }

    // Event handlers (re-query after potential previous clone)
    const els = _getModalEls();
    els.okBtn.onclick = () => {
      if (options.type === 'form') {
        const values = {};
        let valid = true;
        options.fields.forEach(f => {
          const input = document.getElementById('modal-field-' + f.id);
          if (!input) {
            values[f.id] = f.type === 'checkbox' ? false : '';
          } else if (f.type === 'checkbox') {
            values[f.id] = input.checked;
          } else {
            values[f.id] = input.value.trim();
          }
        });
        // Basic required check
        for (const f of options.fields) {
          if (f.type === 'checkbox') {
            if (f.required && !values[f.id]) {
              const errEl = document.getElementById('modal-form-error');
              if (errEl) errEl.textContent = f.requiredMessage || 'Please accept to continue.';
              valid = false;
              break;
            }
            continue;
          }
          if (!values[f.id]) {
            const errEl = document.getElementById('modal-form-error');
            if (errEl) errEl.textContent = 'Please fill in all fields.';
            valid = false;
            break;
          }
        }
        if (!valid) return;
        _closeModal(values);
      } else if (options.type === 'confirm') {
        _closeModal(true);
      } else {
        _closeModal();
      }
    };

    els.cancelBtn.onclick = () => {
      if (options.type === 'confirm') _closeModal(false);
      else _closeModal(null);
    };

    // Enter key submits, Escape cancels
    const keyHandler = (e) => {
      if (e.key === 'Escape') {
        document.removeEventListener('keydown', keyHandler);
        if (options.type === 'confirm') _closeModal(false);
        else if (options.type === 'form') _closeModal(null);
        else _closeModal();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        els.okBtn.click();
      }
    };
    document.addEventListener('keydown', keyHandler);

    // Also remove key handler when closed
    const originalResolve = _modalResolve;
    _modalResolve = (result) => {
      document.removeEventListener('keydown', keyHandler);
      originalResolve(result);
    };

    overlay.style.display = 'flex';
    overlay.setAttribute('aria-hidden', 'false');

    // Focus first input or OK button
    if (options.type === 'form') {
      const first = document.getElementById('modal-field-' + options.fields[0].id);
      if (first) setTimeout(() => first.focus(), 50);
    } else {
      setTimeout(() => els.okBtn.focus(), 50);
    }
  });
}

function showAlert(message, title = 'Gym Grinder') {
  return showModal({ type: 'alert', title, message });
}

function showConfirm(message, title = 'Confirm') {
  return showModal({ type: 'confirm', title, message, okText: 'OK', cancelText: 'Cancel' });
}

function showLoginForm() {
  return showModal({
    type: 'form',
    title: 'Login',
    fields: [
      { id: 'nickname', label: 'Nickname', type: 'text', placeholder: 'Letters and numbers only' },
      { id: 'password', label: 'Password', type: 'password', placeholder: 'Enter Password' }
    ],
    okText: 'Login',
    cancelText: 'Cancel'
  });
}

function showRegisterForm() {
  return showModal({
    type: 'form',
    title: 'Register',
    fields: [
      { id: 'nickname', label: 'Nickname', type: 'text', placeholder: 'Letters and numbers only' },
      { id: 'password', label: 'Password (6–16 chars)', type: 'password', placeholder: 'Choose a Password' },
      { id: 'confirmPassword', label: 'Confirm Password', type: 'password', placeholder: 'Confirm Password' },
      {
        id: 'acceptLegal',
        type: 'checkbox',
        required: true,
        requiredMessage: 'Please accept the Privacy Policy and Terms of Use.',
        htmlLabel: 'I am 16 or older and I accept the <a href="privacy.html" target="_blank" rel="noopener">Privacy Policy</a> and <a href="terms.html" target="_blank" rel="noopener">Terms of Use</a>, including processing of my workout data.'
      }
    ],
    okText: 'Create Account',
    cancelText: 'Cancel'
  });
}

document.addEventListener('DOMContentLoaded', () => {
  // Safety check: Firebase must be loaded
  if (typeof firebase === 'undefined') {
    show('auth-section', 'block');
    showAlert('Firebase failed to load. Check your internet connection and firebase-config.js');
    console.error('Firebase is not defined');
    return;
  }

  try {
    auth = firebase.auth();
    db = firebase.firestore();
  } catch (e) {
    show('auth-section', 'block');
    showAlert('Error initializing Firebase: ' + e.message);
    console.error(e);
    return;
  }

  populateExercises();
  populateCardioExercises();
  setupAuthListeners();
  setupLogout();
  setupDeleteAccount();
  setupTabs();
  setupWorkoutDemo();

  auth.onAuthStateChanged(async (user) => {
    if (user) {
      currentUser = user;
      hide('auth-section');

      try {
        const sessionOk = await establishSingleSession(user);
        if (!sessionOk) return;

        const doc = await db.collection('users').doc(user.uid).get();

        if (!doc.exists) {
          // Document missing – force logout so user can re-register cleanly
          console.error('User document not found');
          await auth.signOut();
          return;
        }

        const data = doc.data();

        if (data.approved === true) {
          // Approved → show the game + header bar
          hide('pending-section');
          show('main-game', 'block');
          show('header-bar', 'flex');
          await loadUserData(user.uid);
          setupWorkoutListeners();
          loadLeaderboards();
        } else {
          // Not yet approved → show waiting screen
          hide('main-game');
          hide('header-bar');
          show('pending-section', 'block');
        }
      } catch (err) {
        console.error('Error checking approval status:', err);
        hide('main-game');
        hide('header-bar');
        show('pending-section', 'block');
      }
    } else {
      stopSessionListener();
      if (!kickedByOtherSession) {
        clearLocalSessionId();
      }
      kickedByOtherSession = false;
      currentUser = null;
      currentUserData = null;
      lastLoggedSet = null;
      lastLoggedCardio = null;
      trainsDirty = true;
      show('auth-section', 'block');
      hide('main-game');
      hide('pending-section');
      hide('header-bar');
    }
  });
});

function generateSessionId() {
  if (window.crypto && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function getLocalSessionId() {
  try { return localStorage.getItem(SESSION_STORAGE_KEY); } catch (_) { return null; }
}

function setLocalSessionId(id) {
  try { localStorage.setItem(SESSION_STORAGE_KEY, id); } catch (_) {}
}

function clearLocalSessionId() {
  try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch (_) {}
}

function stopSessionListener() {
  if (sessionUnsub) {
    sessionUnsub();
    sessionUnsub = null;
  }
}

function startSessionListener(uid, sessionId) {
  stopSessionListener();
  sessionUnsub = db.collection('users').doc(uid).onSnapshot((snap) => {
    if (!snap.exists) return;
    const remoteId = snap.data().activeSessionId;
    if (remoteId && remoteId !== sessionId) {
      kickedByOtherSession = true;
      stopSessionListener();
      clearLocalSessionId();
      auth.signOut().then(() => {
        showAlert('You were signed out because this account logged in on another device.\nOnly one login is allowed at a time.');
      }).catch((e) => console.error('signOut after session kick:', e));
    }
  }, (err) => {
    console.error('Session listener error:', err);
  });
}

/**
 * Enforce a single active session per account.
 * - Explicit Login / first visit on this browser: claim a new session (kicks the other device).
 * - Page refresh on the same browser: keep the stored session if it still matches Firestore.
 * - Stale session (logged in elsewhere): sign out and block this device.
 * Returns false when the user was signed out.
 */
async function establishSingleSession(user) {
  const userRef = db.collection('users').doc(user.uid);
  const doc = await userRef.get();

  if (!doc.exists) {
    // Registration may still be writing the user document
    return true;
  }

  const data = doc.data();
  const localId = getLocalSessionId();
  const remoteId = data.activeSessionId || null;
  const takeOver = pendingNewSession || !localId;
  pendingNewSession = false;

  if (!takeOver && remoteId && localId !== remoteId) {
    kickedByOtherSession = true;
    clearLocalSessionId();
    await auth.signOut();
    await showAlert('This account is already logged in on another device.\nOnly one login is allowed at a time.');
    return false;
  }

  let sessionId = localId;
  if (takeOver) {
    sessionId = generateSessionId();
    setLocalSessionId(sessionId);
    try {
      await userRef.update({
        activeSessionId: sessionId,
        sessionUpdatedAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    } catch (e) {
      console.error('Could not claim session:', e);
    }
  } else if (!remoteId && localId) {
    try {
      await userRef.update({
        activeSessionId: localId,
        sessionUpdatedAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    } catch (e) {
      console.error('Could not write session id:', e);
    }
  }

  startSessionListener(user.uid, sessionId);
  return true;
}

function show(id, display = 'block') {
  const el = document.getElementById(id);
  if (el) el.style.display = display;
}

function hide(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = 'none';
}

// Returns today's date as "YYYY-MM-DD" in Lisbon time (used for daily XP reset)
function getTodayString() {
  // en-CA locale gives YYYY-MM-DD format
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Lisbon' });
}

// Returns the Monday of the current week as "YYYY-MM-DD" in Lisbon time
function getWeekStartString() {
  // Get current date parts in Lisbon timezone
  const lisbonStr = new Date().toLocaleString('en-US', { timeZone: 'Europe/Lisbon' });
  const lisbonDate = new Date(lisbonStr);

  const day = lisbonDate.getDay(); // 0 = Sunday ... 6 = Saturday
  const diff = lisbonDate.getDate() - day + (day === 0 ? -6 : 1); // shift to Monday

  const monday = new Date(lisbonDate);
  monday.setDate(diff);

  // Format as YYYY-MM-DD
  const year = monday.getFullYear();
  const month = String(monday.getMonth() + 1).padStart(2, '0');
  const date = String(monday.getDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

// ─── Muscle system ───────────────────────────────────────────
const ALL_MUSCLES = [
  "Chest", "Back", "Shoulders", "Biceps", "Triceps",
  "Forearms", "Core", "Quads", "Hamstrings", "Glutes", "Calves", "Cardio"
];

// Percentage of XP that goes to each muscle (must sum to 100)
// Ordered alphabetically
const exerciseMuscles = {
  "Bench Press 2 arms":             { Chest: 55, Triceps: 25, Shoulders: 20 },
  "Bent-over Row 2 arms":           { Back: 70, Biceps: 15, Shoulders: 10, Forearms: 5 },
  "Biceps Curl 1 arm":              { Biceps: 85, Forearms: 15 },
  "Bulgarian Split Squat 1 leg bodyweight": { Quads: 40, Glutes: 30, Hamstrings: 20, Core: 10 },
  "Chest Fly 1 arm":                { Chest: 90, Shoulders: 10 },
  "Chest Press Machine 1 arm":      { Chest: 60, Triceps: 25, Shoulders: 15 },
  "Chin Ups bodyweight":            { Back: 45, Biceps: 40, Forearms: 10, Core: 5 },
  "Crunches":                       { Core: 100 },
  "Deadlift 2 arms":                { Back: 35, Hamstrings: 25, Glutes: 25, Quads: 10, Core: 5 },
  "Dip bodyweight":                 { Chest: 40, Triceps: 40, Shoulders: 15, Core: 5 },
  "Glute Kickback Machine 1 leg":   { Glutes: 75, Hamstrings: 20, Core: 5 },
  "Hammer Curl 1 arm":              { Biceps: 60, Forearms: 40 },
  "Hip Abduction 2 legs":           { Glutes: 85, Core: 15 },
  "Incline Bench Press 2 arms":     { Chest: 50, Shoulders: 30, Triceps: 20 },
  "Lat Pulldowns 2 arms":           { Back: 75, Biceps: 20, Forearms: 5 },
  "Lateral Raise 1 arm":            { Shoulders: 90, Forearms: 10 },
  "Leg Abduction 2 legs":           { Glutes: 80, Quads: 10, Core: 10 },
  "Leg Curl 2 legs":                { Hamstrings: 85, Calves: 15 },
  "Leg Extension 2 legs":           { Quads: 90, Core: 10 },
  "Leg Press 2 legs":               { Quads: 50, Glutes: 30, Hamstrings: 15, Calves: 5 },
  "Lying Leg Raises bodyweight":    { Core: 85, Quads: 15 },
  "Lying Triceps Extension 2 arms": { Triceps: 90, Forearms: 10 },
  "Pull Ups bodyweight":            { Back: 60, Biceps: 25, Forearms: 10, Core: 5 },
  "Pull-down 2 arms":               { Back: 75, Biceps: 20, Forearms: 5 },
  "Push Ups bodyweight":            { Chest: 50, Triceps: 25, Shoulders: 15, Core: 10 },
  "Push-down 2 arms":               { Triceps: 85, Forearms: 15 },
  "Row 2 arms":                     { Back: 70, Biceps: 15, Shoulders: 10, Forearms: 5 },
  "Seated Calf Raises 2 legs":      { Calves: 100 },
  "Shoulder Press 2 arms":          { Shoulders: 70, Triceps: 20, Chest: 10 },
  "Squat bodyweight":               { Quads: 40, Glutes: 30, Hamstrings: 15, Core: 10, Calves: 5 },
  "Standing Calf Raises bodyweight":{ Calves: 100 },
  "Wrist Curls 2 hand":             { Forearms: 100 },
  "Wrist Extension 2 hand":         { Forearms: 100 }
};

function emptyMuscles() {
  const m = {};
  ALL_MUSCLES.forEach(name => m[name] = 0);
  return m;
}

// Classification values (factors) from the table – used in XP formula: reps * (weight * factor)^2
// Ordered alphabetically
const exerciseFactors = {
  "Bench Press 2 arms": 0.17,
  "Bent-over Row 2 arms": 0.22,
  "Biceps Curl 1 arm": 0.73,
  "Bulgarian Split Squat 1 leg bodyweight": 0.14,
  "Chest Fly 1 arm": 0.70,
  "Chest Press Machine 1 arm": 0.34,
  "Chin Ups bodyweight": 0.14,
  "Crunches": 0.2,
  "Deadlift 2 arms": 0.20,
  "Dip bodyweight": 0.13,
  "Glute Kickback Machine 1 leg": 0.30,
  "Hammer Curl 1 arm": 0.70,
  "Hip Abduction 2 legs": 0.12,
  "Incline Bench Press 2 arms": 0.19,
  "Lat Pulldowns 2 arms": 0.21,
  "Lateral Raise 1 arm": 0.90,
  "Leg Abduction 2 legs": 0.11,
  "Leg Curl 2 legs": 0.25,
  "Leg Extension 2 legs": 0.16,
  "Leg Press 2 legs": 0.075,
  "Lying Leg Raises bodyweight": 0.12,
  "Lying Triceps Extension 2 arms": 0.38,
  "Pull Ups bodyweight": 0.17,
  "Pull-down 2 arms": 0.22,
  "Push Ups bodyweight": 0.10,
  "Push-down 2 arms": 0.29,
  "Row 2 arms": 0.2,
  "Seated Calf Raises 2 legs": 0.16,
  "Shoulder Press 2 arms": 0.30,
  "Squat bodyweight": 0.09,
  "Standing Calf Raises bodyweight": 0.075,
  "Wrist Curls 2 hand": 0.43,
  "Wrist Extension 2 hand": 0.39
};

// Cardio coefficients – XP = coefficient * kilometers * 20000
const cardioCoefficients = {
  "Stair": 1.00,
  "Swim": 0.242,
  "Run": 0.082,
  "Walk": 0.063,
  "Row": 0.047,
  "Bicycle": 0.033
};

// ─── Exercise Demo URLs ─────────────────────────────────────
// Fill with Firebase Storage (or other) URLs later.
// Empty string or missing key → "No demo for now"
const exerciseDemoUrls = {
  // Strength
  "Bench Press 2 arms": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Bench%20Press.mp4?alt=media&token=09d53843-5ef2-42c1-a8fe-2418e1977b4c",
  "Bent-over Row 2 arms": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Bent-over%20Row%202%20arms.mp4?alt=media&token=180d6415-fe36-4dfc-b46a-558ddf7a0fbc",
  "Biceps Curl 1 arm": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Biceps%20Curl%201%20arm.mp4?alt=media&token=46c9a12f-f9c3-4f0f-b4c2-fb69b48c1e55",
  "Bulgarian Split Squat 1 leg bodyweight": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Bulgarian%20Split%20Squat.mp4?alt=media&token=7a16b57a-81ae-44b6-939e-dfd0c1b35e2e",
  "Chest Fly 1 arm": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/cheast%20fly.mp4?alt=media&token=43c859fa-8a7f-4371-a016-032cb4084cb4",
  "Chest Press Machine 1 arm": "",
  "Chin Ups bodyweight": "",
  "Crunches": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/crunches.mp4?alt=media&token=613bdd88-f9e6-47ff-a6b6-9e19e139b246",
  "Deadlift 2 arms": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/deadlift.mp4?alt=media&token=fb237c09-3f29-43a8-b778-774137ce0c53",
  "Dip bodyweight": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/dips.mp4?alt=media&token=0c13c5c7-ffaa-4610-803b-3d1a07be3f59",
  "Glute Kickback Machine 1 leg": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Glute%20Kickback%20Machine.mp4?alt=media&token=25028768-d41f-4d14-9618-350c3297bd76",
  "Hammer Curl 1 arm": "",
  "Hip Abduction 2 legs": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Hip%20Abduction.mp4?alt=media&token=93918d7c-85e0-44d6-8c6c-a7b008b980a7",
  "Incline Bench Press 2 arms": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/inclined%20beach%20press.mp4?alt=media&token=8ee77080-1152-4523-8a09-c912c0a077bd",
  "Lat Pulldowns 2 arms": "",
  "Lateral Raise 1 arm": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/lateral%20raises.mp4?alt=media&token=fc8cb044-db67-4174-b8e3-96498273238e",
  "Leg Abduction 2 legs": "",
  "Leg Curl 2 legs": "",
  "Leg Extension 2 legs": "",
  "Leg Press 2 legs": "",
  "Lying Leg Raises bodyweight": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/Lying%20Leg%20Raises.mp4?alt=media&token=4db2c654-bc63-41b1-9ccf-185cfcc952a2",
  "Lying Triceps Extension 2 arms": "",
  "Pull Ups bodyweight": "https://firebasestorage.googleapis.com/v0/b/gym-grinder2.firebasestorage.app/o/pull%20ups.mp4?alt=media&token=88019fa4-0d4f-4fc0-aca7-fe3f3eabac27",
  "Pull-down 2 arms": "",
  "Push Ups bodyweight": "",
  "Push-down 2 arms": "",
  "Row 2 arms": "",
  "Seated Calf Raises 2 legs": "",
  "Shoulder Press 2 arms": "",
  "Squat bodyweight": "",
  "Standing Calf Raises bodyweight": "",
  "Wrist Curls 2 hand": "",
  "Wrist Extension 2 hand": "",
  // Cardio (can appear in trains)
  "Stair": "",
  "Swim": "",
  "Run": "",
  "Walk": "",
  "Row": "",
  "Bicycle": ""
};

// Currently open demo key (e.g. "workout:Bench Press 2 arms" or "train:2:Squat bodyweight")
let openDemoKey = null;

/** Close any open demo (pause video, hide container, clear active button) */
function closeAnyOpenDemo() {
  if (!openDemoKey) return;

  // Pause & clear any playing video
  document.querySelectorAll('.demo-container video').forEach(v => {
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {}
  });

  // Hide all demo containers
  document.querySelectorAll('.demo-container').forEach(c => {
    c.style.display = 'none';
    c.innerHTML = '';
  });

  // Remove active style from all demo buttons
  document.querySelectorAll('.demo-btn.active-demo').forEach(b => {
    b.classList.remove('active-demo');
  });

  openDemoKey = null;
}

/**
 * Toggle a demo for the given exercise.
 * @param {string} key        Unique key for this demo instance
 * @param {string} exerciseName
 * @param {HTMLElement} container  The .demo-container element to fill
 * @param {HTMLElement} [btn]      Optional button to mark as active
 */
function toggleExerciseDemo(key, exerciseName, container, btn) {
  if (!container) return;

  // Second click on the same demo → close
  if (openDemoKey === key) {
    closeAnyOpenDemo();
    return;
  }

  // Close any other open demo first
  closeAnyOpenDemo();

  openDemoKey = key;
  if (btn) btn.classList.add('active-demo');

  const url = (exerciseDemoUrls[exerciseName] || '').trim();
  if (!url) {
    container.innerHTML = `<div class="demo-placeholder">No demo for now</div>`;
  } else {
    container.innerHTML = `
      <video class="demo-video"
             src="${escapeHtml(url)}"
             muted loop playsinline autoplay
             preload="metadata"></video>`;
  }
  container.style.display = 'block';
}

function populateExercises() {
  const select = document.getElementById('exercise-select');
  if (!select) return;

  // Always clear previous options so name changes take effect
  select.innerHTML = '';

  // Sort exercises alphabetically
  const exercises = Object.keys(exerciseFactors).sort();
  exercises.forEach(ex => {
    const opt = document.createElement('option');
    opt.value = ex;
    opt.textContent = ex;
    select.appendChild(opt);
  });
}

function populateCardioExercises() {
  const select = document.getElementById('cardio-select');
  if (!select) return;

  select.innerHTML = '';

  // Keep order from the coefficients table (Stair first as highest)
  const exercises = Object.keys(cardioCoefficients);
  exercises.forEach(ex => {
    const opt = document.createElement('option');
    opt.value = ex;
    opt.textContent = ex;
    select.appendChild(opt);
  });
}

/** Wire Demo button + select change on the Workout tab */
function setupWorkoutDemo() {
  const btn = document.getElementById('workout-demo-btn');
  const select = document.getElementById('exercise-select');
  const container = document.getElementById('workout-demo-container');
  if (!btn || !select || !container) return;

  btn.addEventListener('click', () => {
    const exercise = select.value;
    if (!exercise) return;
    const key = `workout:${exercise}`;
    toggleExerciseDemo(key, exercise, container, btn);
  });

  // If the user changes exercise while a workout demo is open, refresh it
  select.addEventListener('change', () => {
    if (openDemoKey && openDemoKey.startsWith('workout:')) {
      const exercise = select.value;
      if (!exercise) {
        closeAnyOpenDemo();
        return;
      }
      // Force open the new exercise (closeAnyOpenDemo is called inside toggle)
      openDemoKey = null; // reset so toggle treats it as a new open
      const key = `workout:${exercise}`;
      toggleExerciseDemo(key, exercise, container, btn);
    }
  });
}

function setupAuthListeners() {
  const loginBtn = document.getElementById('login-btn');
  const registerBtn = document.getElementById('register-btn');

  if (loginBtn) {
    loginBtn.addEventListener('click', handleLogin);
  } else {
    console.error('login-btn not found in HTML');
  }

  if (registerBtn) {
    registerBtn.addEventListener('click', handleRegister);
  } else {
    console.error('register-btn not found in HTML');
  }
}

function setupLogout() {
  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      try {
        stopSessionListener();
        clearLocalSessionId();
        await auth.signOut();
        await showAlert('Logged out successfully!');
      } catch (error) {
        await showAlert('Error logging out: ' + error.message);
      }
    });
  } else {
    console.error('logout-btn not found in HTML');
  }
}

function setupDeleteAccount() {
  const btn = document.getElementById('delete-account-btn');
  if (!btn) {
    console.error('delete-account-btn not found in HTML');
    return;
  }
  btn.addEventListener('click', handleDeleteAccount);
}

async function handleDeleteAccount() {
  if (!currentUser || !db || !auth) {
    await showAlert('You need to be logged in, and Firebase must be online, to delete an account.');
    return;
  }

  const ok1 = await showConfirm(
    'This will permanently delete your account, workout history, trains you created, and leaderboard entry. This cannot be undone.',
    'Delete account?'
  );
  if (!ok1) return;

  const ok2 = await showModal({
    type: 'confirm',
    title: 'Final confirmation',
    message: 'Are you sure? Your Gym Grinder data will be erased.',
    okText: 'Delete forever',
    cancelText: 'Keep account'
  });
  if (!ok2) return;

  const uid = currentUser.uid;
  const userRef = db.collection('users').doc(uid);

  try {
    stopSessionListener();

    // Delete history sets (batched)
    const setsSnap = await userRef.collection('sets').get();
    let batch = db.batch();
    let ops = 0;
    for (const doc of setsSnap.docs) {
      batch.delete(doc.ref);
      ops++;
      if (ops >= 400) {
        await batch.commit();
        batch = db.batch();
        ops = 0;
      }
    }
    if (ops > 0) await batch.commit();

    // Delete trains created by this player
    const trainsSnap = await db.collection('trains').where('createdBy', '==', uid).get();
    batch = db.batch();
    ops = 0;
    for (const doc of trainsSnap.docs) {
      batch.delete(doc.ref);
      ops++;
      if (ops >= 400) {
        await batch.commit();
        batch = db.batch();
        ops = 0;
      }
    }
    if (ops > 0) await batch.commit();

    // Public leaderboard row
    await db.collection('leaderboards').doc(uid).delete().catch(() => {});

    // User profile document
    await userRef.delete();

    clearLocalSessionId();
    currentUserData = null;
    currentUser = null;
    trainsDirty = true;

    try {
      await auth.currentUser.delete();
    } catch (authErr) {
      // Needs a recent login — sign out so the Auth user is not left mid-session
      console.warn('Auth delete failed (may need recent login):', authErr);
      await auth.signOut();
      await showAlert(
        'Your app data was deleted. To finish removing the login itself, log in once more soon after and tap Delete account again, or the owner can remove the Auth user in Firebase.'
      );
      return;
    }

    await showAlert('Account deleted.');
  } catch (error) {
    console.error('Delete account error:', error);
    await showAlert('Could not delete account: ' + error.message);
  }
}

function setupTabs() {
  if (tabsListenerAttached) return;
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;

      // Close any open exercise demo when changing tabs
      closeAnyOpenDemo();

      // Update buttons
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      // Update content
      document.querySelectorAll('.tab-content').forEach(sec => {
        sec.style.display = 'none';
        sec.classList.remove('active');
      });
      const target = document.getElementById(tab);
      if (target) {
        target.style.display = 'block';
        target.classList.add('active');
      }

      // Refresh data when switching to the corresponding tab
      if (tab === 'profile' && currentUser) {
        loadProfile(currentUser.uid);
      }
      if (tab === 'weekly' && currentUser) {
        loadWeeklyProgress(currentUser.uid);
      }
      if (tab === 'history' && currentUser) {
        loadHistory(currentUser.uid);
      }
      if (tab === 'leaderboards') {
        loadLeaderboards();
      }
      if (tab === 'builder' && currentUser) {
        loadBuilder();
      }
      if (tab === 'trains' && currentUser) {
        loadTrainsList();
      }
    });
  });
  tabsListenerAttached = true;
}

async function handleLogin() {
  const result = await showLoginForm();
  if (!result) return; // user cancelled

  const { nickname, password } = result;
  const email = `${nickname.toLowerCase()}@gymgrinder.app`;

  try {
    pendingNewSession = true; // this login takes over and kicks any other device
    await auth.signInWithEmailAndPassword(email, password);
    await showAlert('✅ Login successful!');
  } catch (error) {
    pendingNewSession = false;
    if (error.code === 'auth/user-not-found' || error.code === 'auth/invalid-credential') {
      await showAlert('Account not found or wrong password. Please Register first or check your details.');
    } else if (error.code === 'auth/wrong-password') {
      await showAlert('Wrong password.');
    } else {
      await showAlert('Login error: ' + error.message);
    }
  }
}

async function handleRegister() {
  const result = await showRegisterForm();
  if (!result) return; // user cancelled

  const { nickname, password, confirmPassword, acceptLegal } = result;

  if (!acceptLegal) {
    await showAlert('Please accept the Privacy Policy and Terms of Use to create an account.');
    return;
  }

  // Nickname: letters and numbers only, 3–16 characters
  if (!/^[a-zA-Z0-9]{3,16}$/.test(nickname)) {
    await showAlert('Nickname must be 3–16 characters and contain only letters and numbers.');
    return;
  }

  // Password: 6–16 characters
  if (password.length < 6 || password.length > 16) {
    await showAlert('Password must be between 6 and 16 characters!');
    return;
  }
  if (password !== confirmPassword) {
    await showAlert('Passwords do not match!');
    return;
  }

  const email = `${nickname.toLowerCase()}@gymgrinder.app`;

  try {
    const userCred = await auth.createUserWithEmailAndPassword(email, password);
    const sessionId = generateSessionId();
    setLocalSessionId(sessionId);
    await db.collection('users').doc(userCred.user.uid).set({
      nickname: nickname,
      level: 1,
      xp: 0,
      strength: 10,
      approved: false,          // new players start locked until admin approves
      dailyXP: 0,
      weeklyXP: 0,
      lastDailyReset: getTodayString(),
      lastWeeklyReset: getWeekStartString(),
      muscles: emptyMuscles(),
      weeklyMuscles: emptyMuscles(),
      trainCount: 0,            // used by security rules to enforce max 6 trains
      setCount: 0,              // tracks number of history sets so we can prune without full scans
      activeSessionId: sessionId,
      sessionUpdatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      acceptedTermsAt: firebase.firestore.FieldValue.serverTimestamp(),
      privacyConsent: true
    });
    startSessionListener(userCred.user.uid, sessionId);
    await showAlert('✅ Account created!\n\nWaiting for approval.\nYou will be able to play once the app owner activates your account in Firebase.');
  } catch (error) {
    if (error.code === 'auth/email-already-in-use') {
      await showAlert('This nickname is already taken. Please choose another one.');
    } else {
      await showAlert('Registration error: ' + error.message);
    }
  }
}

/**
 * Keep the public leaderboard entry in sync with the private user document.
 * Only writes the fields allowed by the Firestore rules for /leaderboards.
 * Called after every relevant user-data change and on every login of an approved player.
 */
async function syncLeaderboard(uid, data) {
  if (!uid || !data) return;
  try {
    await db.collection('leaderboards').doc(uid).set({
      nickname: data.nickname || 'Unknown',
      level: data.level || 1,
      xp: data.xp || 0,
      dailyXP: data.dailyXP || 0,
      weeklyXP: data.weeklyXP || 0,
      lastDailyReset: data.lastDailyReset || getTodayString(),
      lastWeeklyReset: data.lastWeeklyReset || getWeekStartString(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  } catch (e) {
    console.error('syncLeaderboard error:', e);
  }
}

async function loadUserData(uid) {
  try {
    const doc = await db.collection('users').doc(uid).get();
    if (doc.exists) {
      const data = doc.data();
      // Update profile button: "👤 Alex · Lv 4"
      const profileBtn = document.getElementById('profile-btn');
      if (profileBtn) {
        const nick = data.nickname || 'Profile';
        const lvl = data.level || 1;
        profileBtn.textContent = `👤 ${nick} · Lv ${lvl}`;
      }

      // Reset dailyXP / weeklyXP / weeklyMuscles if the period has changed
      const today = getTodayString();
      const weekStart = getWeekStartString();
      const updates = {};

      // Ensure muscles object has every entry from ALL_MUSCLES (e.g. newly added Cardio)
      const ensureFull = (m) => {
        const full = emptyMuscles();
        if (m) Object.assign(full, m);
        return full;
      };
      const fullMuscles = ensureFull(data.muscles);
      const fullWeekly = ensureFull(data.weeklyMuscles);
      // Only write if something was missing
      if (!data.muscles || Object.keys(data.muscles).length < ALL_MUSCLES.length) {
        updates.muscles = fullMuscles;
      }
      if (!data.weeklyMuscles || Object.keys(data.weeklyMuscles).length < ALL_MUSCLES.length) {
        updates.weeklyMuscles = fullWeekly;
      }

      if (data.lastDailyReset !== today) {
        updates.dailyXP = 0;
        updates.lastDailyReset = today;
      }
      if (data.lastWeeklyReset !== weekStart) {
        updates.weeklyXP = 0;
        updates.weeklyMuscles = emptyMuscles();
        updates.lastWeeklyReset = weekStart;
      }

      // Ensure trainCount exists and is in sync with real number of trains
      // (needed for the security rule that enforces max 6 trains)
      if (typeof data.trainCount !== 'number') {
        try {
          const trainSnap = await db.collection('trains')
            .where('createdBy', '==', uid)
            .get();
          updates.trainCount = trainSnap.size;
        } catch (e) {
          updates.trainCount = 0;
        }
      }

      // Ensure setCount exists (one-time count of history sets for smart pruning)
      if (typeof data.setCount !== 'number') {
        try {
          const setsSnap = await db.collection('users').doc(uid).collection('sets').get();
          updates.setCount = setsSnap.size;
        } catch (e) {
          updates.setCount = 0;
        }
      }

      if (Object.keys(updates).length > 0) {
        await db.collection('users').doc(uid).update(updates);
      }

      // Always keep the public leaderboard entry up to date
      // (also creates it the first time an approved user logs in)
      const finalData = { ...data, ...updates };
      currentUserData = finalData;   // keep in-memory cache
      await syncLeaderboard(uid, finalData);
    }
  } catch (e) {
    console.error('loadUserData error:', e);
  }
}

/**
 * Prune oldest history sets when we exceed MAX_HISTORY_SETS.
 * Only reads the excess documents (not the whole collection).
 * Updates setCount on the user document and the in-memory cache.
 */
async function pruneOldSets(userRef, currentCount) {
  if (currentCount <= MAX_HISTORY_SETS) return currentCount;
  const excess = currentCount - MAX_HISTORY_SETS;
  const oldestSnap = await userRef.collection('sets')
    .orderBy('createdAt', 'asc')
    .limit(excess)
    .get();
  if (oldestSnap.empty) return currentCount;
  const batch = db.batch();
  oldestSnap.docs.forEach(d => batch.delete(d.ref));
  const newCount = currentCount - oldestSnap.size;
  batch.update(userRef, { setCount: newCount });
  await batch.commit();
  if (currentUserData) currentUserData.setCount = newCount;
  return newCount;
}

function calculateCumulativeXP(level) {
  let total = 0;
  for (let i = 1; i < level; i++) total += i * 1000;
  return total;
}

function muscleLevel(xp) {
  // Simple level: every 5000 XP = 1 muscle level
  return Math.floor((xp || 0) / 5000) + 1;
}

function muscleProgress(xp) {
  // XP toward next muscle level (0–4999)
  return ((xp || 0) % 5000);
}

async function loadProfile(uid) {
  try {
    // Prefer in-memory cache to avoid an extra read
    let data = (currentUserData && currentUser && uid === currentUser.uid) ? currentUserData : null;
    if (!data) {
      const doc = await db.collection('users').doc(uid).get();
      if (!doc.exists) return;
      data = doc.data();
      if (uid === currentUser?.uid) currentUserData = data;
    }

    const muscles = data.muscles || emptyMuscles();
    const nextLevelXP = calculateCumulativeXP(data.level || 1) + (data.level || 1) * 1000;

    // Header
    const header = document.getElementById('profile-header');
    if (header) {
      header.innerHTML = `
        <strong>${escapeHtml(data.nickname)}</strong><br>
        Level ${data.level} · ${data.xp || 0} / ${nextLevelXP} XP · Strength ${data.strength || 10}
      `;
    }

    // Muscle grid
    const grid = document.getElementById('muscle-grid');
    if (!grid) return;

    // Sort by XP descending so strongest muscles appear first
    const sorted = ALL_MUSCLES
      .map(name => ({ name, xp: muscles[name] || 0 }))
      .sort((a, b) => b.xp - a.xp);

    let html = '';
    sorted.forEach(({ name, xp }) => {
      const lvl = muscleLevel(xp);
      const prog = muscleProgress(xp);
      const progPct = Math.floor((prog / 5000) * 100);
      html += `
        <div class="muscle-card">
          <div class="muscle-name">${name}</div>
          <div class="muscle-level">Lv ${lvl}</div>
          <div class="muscle-xp">${xp} XP</div>
          <div class="progress-bar">
            <div class="progress-fill" style="width: ${progPct}%"></div>
          </div>
          <div class="muscle-next">${prog}/5000 to next</div>
        </div>
      `;
    });
    grid.innerHTML = html;
  } catch (e) {
    console.error('loadProfile error:', e);
  }
}

async function loadWeeklyProgress(uid) {
  try {
    // Prefer in-memory cache to avoid an extra read
    let data = (currentUserData && currentUser && uid === currentUser.uid) ? currentUserData : null;
    if (!data) {
      const doc = await db.collection('users').doc(uid).get();
      if (!doc.exists) return;
      data = doc.data();
      if (uid === currentUser?.uid) currentUserData = data;
    }

    const weekStart = getWeekStartString();

    // Ensure weeklyMuscles is current (in case reset hasn't run yet this session)
    let weeklyMuscles = data.weeklyMuscles || emptyMuscles();
    let weeklyXP = data.weeklyXP || 0;
    if (data.lastWeeklyReset !== weekStart) {
      weeklyMuscles = emptyMuscles();
      weeklyXP = 0;
    }

    // Header
    const header = document.getElementById('weekly-header');
    if (header) {
      header.innerHTML = `
        <strong>This week</strong><br>
        Total weekly XP: <span style="color:#00ff88">${weeklyXP}</span>
      `;
    }

    // Muscle grid – sort by weekly XP descending
    const grid = document.getElementById('weekly-muscle-grid');
    if (!grid) return;

    const sorted = ALL_MUSCLES
      .map(name => ({ name, xp: weeklyMuscles[name] || 0 }))
      .sort((a, b) => b.xp - a.xp);

    const maxXP = Math.max(...sorted.map(m => m.xp), 1); // avoid division by 0

    let html = '';
    sorted.forEach(({ name, xp }) => {
      const pct = Math.round((xp / maxXP) * 100);
      const isZero = xp === 0;
      html += `
        <div class="muscle-card ${isZero ? 'muscle-zero' : ''}">
          <div class="muscle-name">${name}</div>
          <div class="muscle-xp">${xp} XP this week</div>
          <div class="progress-bar">
            <div class="progress-fill" style="width: ${pct}%"></div>
          </div>
          <div class="muscle-next">${isZero ? 'Not worked yet' : `${pct}% of top muscle`}</div>
        </div>
      `;
    });
    grid.innerHTML = html;
  } catch (e) {
    console.error('loadWeeklyProgress error:', e);
  }
}

function formatSetDate(timestamp) {
  if (!timestamp || !timestamp.toDate) return '—';
  const d = timestamp.toDate();
  return d.toLocaleString('en-GB', {
    timeZone: 'Europe/Lisbon',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

async function loadHistory(uid) {
  const listEl = document.getElementById('sets-list');
  if (!listEl) return;

  listEl.innerHTML = '<p class="hint">Loading…</p>';

  try {
    const snap = await db.collection('users').doc(uid).collection('sets')
      .orderBy('createdAt', 'desc')
      .limit(30)
      .get();

    if (snap.empty) {
      listEl.innerHTML = '<p class="hint">No sets logged yet. Confirm a set on the Workout tab!</p>';
      return;
    }

    let html = '';
    snap.forEach(doc => {
      const s = doc.data();
      const isCardio = s.type === 'cardio';
      const details = isCardio
        ? `<span>${s.kilometers ?? '—'} km</span>`
        : `<span>${s.weight ?? '—'} kg</span><span>×</span><span>${s.reps ?? '—'} reps</span>`;
      const trainBadge = s.trainName
        ? `<div class="set-train">📋 ${escapeHtml(s.trainName)}</div>`
        : '';
      html += `
        <div class="set-card">
          ${trainBadge}
          <div class="set-exercise">${escapeHtml(s.exercise || '—')}${isCardio ? ' 🏃' : ' 🏋️'}</div>
          <div class="set-details">
            ${details}
          </div>
          <div class="set-xp">+${s.xp ?? 0} XP</div>
          <div class="set-date">${formatSetDate(s.createdAt)}</div>
        </div>
      `;
    });
    listEl.innerHTML = html;
  } catch (e) {
    console.error('loadHistory error:', e);
    listEl.innerHTML = '<p class="hint">Could not load history. Check console for details.</p>';
  }
}

function setupWorkoutListeners() {
  if (workoutListenerAttached) return;
  const btn = document.getElementById('confirm-btn');
  if (btn) {
    btn.addEventListener('click', logWorkout);
  }
  const undoBtn = document.getElementById('undo-btn');
  if (undoBtn) {
    undoBtn.addEventListener('click', undoLastSet);
  }
  // Cardio listeners
  const cardioBtn = document.getElementById('cardio-confirm-btn');
  if (cardioBtn) {
    cardioBtn.addEventListener('click', logCardio);
  }
  const cardioUndoBtn = document.getElementById('cardio-undo-btn');
  if (cardioUndoBtn) {
    cardioUndoBtn.addEventListener('click', undoLastCardio);
  }
  workoutListenerAttached = true;
}

async function logWorkout() {
  const exercise = document.getElementById('exercise-select').value;
  const weight = parseFloat(document.getElementById('weight').value);
  const reps = parseInt(document.getElementById('reps').value);

  if (isNaN(weight) || isNaN(reps) || reps < 1) {
    await showAlert('Please enter valid weight and reps!');
    return;
  }

  const factor = exerciseFactors[exercise] ?? 0.1;  // fallback if somehow missing
  const xpGain = Math.floor(reps * Math.pow(weight * factor, 2));

  // Muscle distribution for this exercise
  const muscleMap = exerciseMuscles[exercise] || {};
  const muscleGains = {};
  for (const [muscle, pct] of Object.entries(muscleMap)) {
    muscleGains[muscle] = Math.floor(xpGain * (pct / 100));
  }

  // ── Confirmation dialog (requires OK) ───────────────────
  const musclePreview = Object.entries(muscleGains)
    .filter(([, g]) => g > 0)
    .map(([m, g]) => `${m} +${g}`)
    .join(', ');
  const confirmMsg =
    `Confirm this set?\n\n` +
    `${exercise}\n` +
    `${weight} kg × ${reps} reps\n` +
    `+${xpGain} XP` +
    (musclePreview ? `\n(${musclePreview})` : '') +
    `\n\nClick OK to save, or Cancel to abort.`;
  if (!(await showConfirm(confirmMsg))) {
    return; // user cancelled
  }

  try {
    const userRef = db.collection('users').doc(currentUser.uid);

    // Prefer in-memory cache; fall back to a single read only if needed
    let data = currentUserData;
    if (!data) {
      const doc = await userRef.get();
      if (!doc.exists) {
        await showAlert('User data not found.');
        return;
      }
      data = doc.data();
    }

    let newXP = (data.xp || 0) + xpGain;
    let newLevel = data.level || 1;

    while (newXP >= calculateCumulativeXP(newLevel) + newLevel * 1000) {
      newLevel++;
    }

    const strengthGain = Math.floor(xpGain / 30);
    const newStrength = Math.floor((data.strength || 10) + strengthGain);

    // Merge lifetime muscle XP
    const currentMuscles = data.muscles || emptyMuscles();
    const updatedMuscles = { ...currentMuscles };
    for (const [muscle, gain] of Object.entries(muscleGains)) {
      updatedMuscles[muscle] = (updatedMuscles[muscle] || 0) + gain;
    }

    // Reset dailyXP / weeklyXP / weeklyMuscles if the period has changed, then add the gain
    const today = getTodayString();
    const weekStart = getWeekStartString();

    let dailyXP = data.dailyXP || 0;
    if (data.lastDailyReset !== today) {
      dailyXP = 0;
    }
    dailyXP += xpGain;

    let weeklyXP = data.weeklyXP || 0;
    let currentWeeklyMuscles = data.weeklyMuscles || emptyMuscles();
    if (data.lastWeeklyReset !== weekStart) {
      weeklyXP = 0;
      currentWeeklyMuscles = emptyMuscles();
    }
    weeklyXP += xpGain;

    // Merge weekly muscle XP
    const updatedWeeklyMuscles = { ...currentWeeklyMuscles };
    for (const [muscle, gain] of Object.entries(muscleGains)) {
      updatedWeeklyMuscles[muscle] = (updatedWeeklyMuscles[muscle] || 0) + gain;
    }

    const newSetCount = (typeof data.setCount === 'number' ? data.setCount : 0) + 1;

    await userRef.update({
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP: dailyXP,
      lastDailyReset: today,
      weeklyXP: weeklyXP,
      lastWeeklyReset: weekStart,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    });

    // Update in-memory cache immediately
    currentUserData = {
      ...data,
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP,
      lastDailyReset: today,
      weeklyXP,
      lastWeeklyReset: weekStart,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    };

    // Save individual set for History page
    const setsRef = userRef.collection('sets');
    const setDocRef = await setsRef.add({
      exercise: exercise,
      weight: weight,
      reps: reps,
      xp: xpGain,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });

    // Smart prune: only read the excess oldest documents (not the whole collection)
    await pruneOldSets(userRef, newSetCount);

    // Keep public leaderboard in sync (write only, no extra reads)
    await syncLeaderboard(currentUser.uid, currentUserData);

    // Store everything needed for a perfect undo
    lastLoggedSet = {
      setId: setDocRef.id,
      xpGain,
      strengthGain,
      muscleGains,
      exercise,
      weight,
      reps
    };

    // Show the Undo button
    const undoBtn = document.getElementById('undo-btn');
    if (undoBtn) undoBtn.style.display = 'inline-block';

    // Build nice message showing muscle gains
    let muscleMsg = Object.entries(muscleGains)
      .filter(([, g]) => g > 0)
      .map(([m, g]) => `${m} +${g}`)
      .join(', ');

    const logMsg = document.getElementById('log-message');
    if (logMsg) {
      logMsg.innerHTML = `✅ +${xpGain} XP from ${escapeHtml(exercise)}!<br><span class="muscle-gains">${escapeHtml(muscleMsg)}</span>`;
    }

    // Refresh the profile button text (no extra read)
    const profileBtn = document.getElementById('profile-btn');
    if (profileBtn) {
      profileBtn.textContent = `👤 ${currentUserData.nickname || 'Profile'} · Lv ${newLevel}`;
    }

  } catch (error) {
    console.error('Workout error:', error);
    await showAlert('Error saving workout.');
  }
}

async function undoLastSet() {
  if (!lastLoggedSet || !currentUser) {
    await showAlert('Nothing to undo.');
    return;
  }

  const { setId, xpGain, strengthGain, muscleGains, exercise, weight, reps } = lastLoggedSet;

  if (!(await showConfirm(
    `Undo the last set?\n\n` +
    `${exercise}\n` +
    `${weight} kg × ${reps} reps\n` +
    `−${xpGain} XP\n\n` +
    `This cannot be undone again. Click OK to confirm.`
  ))) {
    return;
  }

  try {
    const userRef = db.collection('users').doc(currentUser.uid);

    // Prefer in-memory cache
    let data = currentUserData;
    if (!data) {
      const doc = await userRef.get();
      if (!doc.exists) {
        await showAlert('User data not found.');
        return;
      }
      data = doc.data();
    }

    // Subtract XP and recalculate level from the new total
    let newXP = Math.max(0, (data.xp || 0) - xpGain);
    let newLevel = 1;
    while (newXP >= calculateCumulativeXP(newLevel) + newLevel * 1000) {
      newLevel++;
    }

    // Subtract strength (never go below 10)
    const newStrength = Math.max(10, (data.strength || 10) - strengthGain);

    // Subtract muscle XP (lifetime)
    const updatedMuscles = { ...(data.muscles || emptyMuscles()) };
    for (const [muscle, gain] of Object.entries(muscleGains)) {
      updatedMuscles[muscle] = Math.max(0, (updatedMuscles[muscle] || 0) - gain);
    }

    // Subtract weekly muscle XP
    const updatedWeeklyMuscles = { ...(data.weeklyMuscles || emptyMuscles()) };
    for (const [muscle, gain] of Object.entries(muscleGains)) {
      updatedWeeklyMuscles[muscle] = Math.max(0, (updatedWeeklyMuscles[muscle] || 0) - gain);
    }

    // Subtract daily / weekly XP (floor at 0)
    const newDailyXP = Math.max(0, (data.dailyXP || 0) - xpGain);
    const newWeeklyXP = Math.max(0, (data.weeklyXP || 0) - xpGain);
    const newSetCount = Math.max(0, (typeof data.setCount === 'number' ? data.setCount : 1) - 1);

    await userRef.update({
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP: newDailyXP,
      weeklyXP: newWeeklyXP,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    });

    // Delete the exact set document
    await userRef.collection('sets').doc(setId).delete();

    // Update in-memory cache
    currentUserData = {
      ...data,
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP: newDailyXP,
      weeklyXP: newWeeklyXP,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    };

    // Keep public leaderboard in sync
    await syncLeaderboard(currentUser.uid, currentUserData);

    // Clear undo state and hide button
    lastLoggedSet = null;
    const undoBtn = document.getElementById('undo-btn');
    if (undoBtn) undoBtn.style.display = 'none';

    const logMsg = document.getElementById('log-message');
    if (logMsg) {
      logMsg.innerHTML = `↩️ Last set undone (−${xpGain} XP)`;
    }

    // Refresh the profile button text
    const profileBtn = document.getElementById('profile-btn');
    if (profileBtn) {
      profileBtn.textContent = `👤 ${currentUserData.nickname || 'Profile'} · Lv ${newLevel}`;
    }

    // Refresh history if that tab is currently visible
    const historySection = document.getElementById('history');
    if (historySection && historySection.style.display !== 'none') {
      loadHistory(currentUser.uid);
    }

  } catch (error) {
    console.error('Undo error:', error);
    await showAlert('Error undoing the set. Please try again.');
  }
}

async function logCardio() {
  const exercise = document.getElementById('cardio-select').value;
  const km = parseFloat(document.getElementById('kilometers').value);

  if (isNaN(km) || km <= 0) {
    await showAlert('Please enter a valid distance in kilometers!');
    return;
  }

  const coeff = cardioCoefficients[exercise] ?? 0.05;
  const xpGain = Math.floor(coeff * km * 20000);

  // Cardio XP goes 100% to the fictitious "Cardio" body part
  const muscleGains = { Cardio: xpGain };

  // ── Confirmation dialog ─────────────────────────────────
  const confirmMsg =
    `Confirm this cardio session?\n\n` +
    `${exercise}\n` +
    `${km} km\n` +
    `+${xpGain} XP\n` +
    `(Cardio +${xpGain})\n\n` +
    `Click OK to save, or Cancel to abort.`;
  if (!(await showConfirm(confirmMsg))) {
    return;
  }

  try {
    const userRef = db.collection('users').doc(currentUser.uid);

    // Prefer in-memory cache
    let data = currentUserData;
    if (!data) {
      const doc = await userRef.get();
      if (!doc.exists) {
        await showAlert('User data not found.');
        return;
      }
      data = doc.data();
    }

    let newXP = (data.xp || 0) + xpGain;
    let newLevel = data.level || 1;

    while (newXP >= calculateCumulativeXP(newLevel) + newLevel * 1000) {
      newLevel++;
    }

    const strengthGain = Math.floor(xpGain / 30);
    const newStrength = Math.floor((data.strength || 10) + strengthGain);

    // Merge lifetime muscle XP (only Cardio)
    const currentMuscles = data.muscles || emptyMuscles();
    const updatedMuscles = { ...currentMuscles };
    updatedMuscles.Cardio = (updatedMuscles.Cardio || 0) + xpGain;

    // Reset dailyXP / weeklyXP / weeklyMuscles if the period has changed, then add the gain
    const today = getTodayString();
    const weekStart = getWeekStartString();

    let dailyXP = data.dailyXP || 0;
    if (data.lastDailyReset !== today) {
      dailyXP = 0;
    }
    dailyXP += xpGain;

    let weeklyXP = data.weeklyXP || 0;
    let currentWeeklyMuscles = data.weeklyMuscles || emptyMuscles();
    if (data.lastWeeklyReset !== weekStart) {
      weeklyXP = 0;
      currentWeeklyMuscles = emptyMuscles();
    }
    weeklyXP += xpGain;

    // Merge weekly muscle XP (only Cardio)
    const updatedWeeklyMuscles = { ...currentWeeklyMuscles };
    updatedWeeklyMuscles.Cardio = (updatedWeeklyMuscles.Cardio || 0) + xpGain;

    const newSetCount = (typeof data.setCount === 'number' ? data.setCount : 0) + 1;

    await userRef.update({
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP: dailyXP,
      lastDailyReset: today,
      weeklyXP: weeklyXP,
      lastWeeklyReset: weekStart,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    });

    // Update in-memory cache
    currentUserData = {
      ...data,
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP,
      lastDailyReset: today,
      weeklyXP,
      lastWeeklyReset: weekStart,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    };

    // Save individual session for History page
    const setsRef = userRef.collection('sets');
    const setDocRef = await setsRef.add({
      type: 'cardio',
      exercise: exercise,
      kilometers: km,
      xp: xpGain,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });

    // Smart prune: only read the excess oldest documents
    await pruneOldSets(userRef, newSetCount);

    // Keep public leaderboard in sync
    await syncLeaderboard(currentUser.uid, currentUserData);

    // Store everything needed for a perfect undo
    lastLoggedCardio = {
      setId: setDocRef.id,
      xpGain,
      strengthGain,
      muscleGains,
      exercise,
      kilometers: km
    };

    // Show the Undo button
    const undoBtn = document.getElementById('cardio-undo-btn');
    if (undoBtn) undoBtn.style.display = 'inline-block';

    const logMsg = document.getElementById('cardio-log-message');
    if (logMsg) {
      logMsg.innerHTML = `✅ +${xpGain} XP from ${escapeHtml(exercise)} (${km} km)!<br><span class="muscle-gains">Cardio +${xpGain}</span>`;
    }

    // Refresh the profile button text
    const profileBtn = document.getElementById('profile-btn');
    if (profileBtn) {
      profileBtn.textContent = `👤 ${currentUserData.nickname || 'Profile'} · Lv ${newLevel}`;
    }

  } catch (error) {
    console.error('Cardio error:', error);
    await showAlert('Error saving cardio session.');
  }
}

async function undoLastCardio() {
  if (!lastLoggedCardio || !currentUser) {
    await showAlert('Nothing to undo.');
    return;
  }

  const { setId, xpGain, strengthGain, muscleGains, exercise, kilometers } = lastLoggedCardio;

  if (!(await showConfirm(
    `Undo the last cardio session?\n\n` +
    `${exercise}\n` +
    `${kilometers} km\n` +
    `−${xpGain} XP\n\n` +
    `This cannot be undone again. Click OK to confirm.`
  ))) {
    return;
  }

  try {
    const userRef = db.collection('users').doc(currentUser.uid);

    // Prefer in-memory cache
    let data = currentUserData;
    if (!data) {
      const doc = await userRef.get();
      if (!doc.exists) {
        await showAlert('User data not found.');
        return;
      }
      data = doc.data();
    }

    // Subtract XP and recalculate level from the new total
    let newXP = Math.max(0, (data.xp || 0) - xpGain);
    let newLevel = 1;
    while (newXP >= calculateCumulativeXP(newLevel) + newLevel * 1000) {
      newLevel++;
    }

    // Subtract strength (never go below 10)
    const newStrength = Math.max(10, (data.strength || 10) - strengthGain);

    // Subtract muscle XP (lifetime) – only Cardio
    const updatedMuscles = { ...(data.muscles || emptyMuscles()) };
    updatedMuscles.Cardio = Math.max(0, (updatedMuscles.Cardio || 0) - xpGain);

    // Subtract weekly muscle XP
    const updatedWeeklyMuscles = { ...(data.weeklyMuscles || emptyMuscles()) };
    updatedWeeklyMuscles.Cardio = Math.max(0, (updatedWeeklyMuscles.Cardio || 0) - xpGain);

    // Subtract daily / weekly XP (floor at 0)
    const newDailyXP = Math.max(0, (data.dailyXP || 0) - xpGain);
    const newWeeklyXP = Math.max(0, (data.weeklyXP || 0) - xpGain);
    const newSetCount = Math.max(0, (typeof data.setCount === 'number' ? data.setCount : 1) - 1);

    await userRef.update({
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP: newDailyXP,
      weeklyXP: newWeeklyXP,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    });

    // Delete the exact set document
    await userRef.collection('sets').doc(setId).delete();

    // Update in-memory cache
    currentUserData = {
      ...data,
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP: newDailyXP,
      weeklyXP: newWeeklyXP,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    };

    // Keep public leaderboard in sync
    await syncLeaderboard(currentUser.uid, currentUserData);

    // Clear undo state and hide button
    lastLoggedCardio = null;
    const undoBtn = document.getElementById('cardio-undo-btn');
    if (undoBtn) undoBtn.style.display = 'none';

    const logMsg = document.getElementById('cardio-log-message');
    if (logMsg) {
      logMsg.innerHTML = `↩️ Last cardio session undone (−${xpGain} XP)`;
    }

    // Refresh the profile button text
    const profileBtn = document.getElementById('profile-btn');
    if (profileBtn) {
      profileBtn.textContent = `👤 ${currentUserData.nickname || 'Profile'} · Lv ${newLevel}`;
    }

    // Refresh history if that tab is currently visible
    const historySection = document.getElementById('history');
    if (historySection && historySection.style.display !== 'none') {
      loadHistory(currentUser.uid);
    }

  } catch (error) {
    console.error('Cardio undo error:', error);
    await showAlert('Error undoing the cardio session. Please try again.');
  }
}

async function loadLeaderboards() {
  // Public ranking data lives in the separate /leaderboards collection
  // (users collection is private – only the owner can read their own document)

  // ── Global (by XP) ──────────────────────────────────────
  try {
    const globalSnap = await db.collection('leaderboards').orderBy('xp', 'desc').limit(20).get();
    let html = '<h3>🌍 Global Top 20</h3><ol>';
    globalSnap.forEach(doc => {
      const d = doc.data();
      html += `<li>${escapeHtml(d.nickname)} — Level ${d.level} (${d.xp} XP)</li>`;
    });
    html += '</ol>';
    const globalLb = document.getElementById('global-lb');
    if (globalLb) globalLb.innerHTML = html;
  } catch (e) {
    console.error('Global leaderboard error:', e);
  }

  // ── Daily (by highest dailyXP) – only active players ────
  try {
    const today = getTodayString();
    const dailySnap = await db.collection('leaderboards')
      .orderBy('dailyXP', 'desc')
      .limit(30) // fetch more so we can filter down to 10 active
      .get();

    let dailyHTML = '<h3>📅 Daily Top 10</h3><ol>';
    let count = 0;

    dailySnap.forEach(doc => {
      if (count >= 10) return;
      const d = doc.data();
      // Only show players who are active today
      if (d.lastDailyReset === today) {
        dailyHTML += `<li>${escapeHtml(d.nickname)} — ${d.dailyXP || 0} XP</li>`;
        count++;
      }
    });

    if (count === 0) {
      dailyHTML += '<li>No active players today yet</li>';
    }
    dailyHTML += '</ol>';
    const dailyLb = document.getElementById('daily-lb');
    if (dailyLb) dailyLb.innerHTML = dailyHTML;
  } catch (e) {
    console.error('Daily leaderboard error:', e);
  }

  // ── Weekly (by highest weeklyXP) – only active players ──
  try {
    const weekStart = getWeekStartString();
    const weeklySnap = await db.collection('leaderboards')
      .orderBy('weeklyXP', 'desc')
      .limit(30) // fetch more so we can filter down to 10 active
      .get();

    let weeklyHTML = '<h3>📆 Weekly Top 10</h3><ol>';
    let count = 0;

    weeklySnap.forEach(doc => {
      if (count >= 10) return;
      const d = doc.data();
      // Only show players who are active this week
      if (d.lastWeeklyReset === weekStart) {
        weeklyHTML += `<li>${escapeHtml(d.nickname)} — ${d.weeklyXP || 0} XP</li>`;
        count++;
      }
    });

    if (count === 0) {
      weeklyHTML += '<li>No active players this week yet</li>';
    }
    weeklyHTML += '</ol>';
    const weeklyLb = document.getElementById('weekly-lb');
    if (weeklyLb) weeklyLb.innerHTML = weeklyHTML;
  } catch (e) {
    console.error('Weekly leaderboard error:', e);
  }
}

// ═══════════════════════════════════════════════════════════
//  TRAIN BUILDER  +  PRE-PREPARED TRAINS
// ═══════════════════════════════════════════════════════════

/** Body parts available as tags (Full Body + all muscles including Cardio) */
function getBodyPartOptions() {
  return ['Full Body', ...ALL_MUSCLES];
}

/** Sorted list of all exercises (strength + cardio) */
function getExerciseNames() {
  const strength = Object.keys(exerciseFactors);
  const cardio = Object.keys(cardioCoefficients);
  return [...strength, ...cardio].sort();
}

/** True if the exercise is a cardio activity */
function isCardioExercise(name) {
  return Object.prototype.hasOwnProperty.call(cardioCoefficients, name);
}

/** Icon for an exercise (placed on the right of the name) */
function exerciseIcon(name) {
  return isCardioExercise(name) ? '🏃' : '🏋️';
}

/** Display label: "Name 🏋️" or "Name 🏃" */
function exerciseLabel(name) {
  if (!name) return '';
  return `${name} ${exerciseIcon(name)}`;
}

/** Fetch current user's nickname (uses in-memory cache when available) */
async function getCurrentNickname() {
  if (!currentUser) return 'Unknown';
  if (currentUserData && currentUserData.nickname) return currentUserData.nickname;
  try {
    const doc = await db.collection('users').doc(currentUser.uid).get();
    if (doc.exists) {
      const data = doc.data();
      currentUserData = { ...(currentUserData || {}), ...data };
      return data.nickname || 'Unknown';
    }
    return 'Unknown';
  } catch {
    return 'Unknown';
  }
}

// ─── BUILDER TAB ───────────────────────────────────────────

async function loadBuilder() {
  const listEl = document.getElementById('builder-my-trains');
  const statusEl = document.getElementById('builder-status');
  const createBtn = document.getElementById('builder-create-btn');
  const formEl = document.getElementById('builder-form');

  if (!listEl || !currentUser) return;

  // Hide form when switching back to list
  if (formEl) formEl.style.display = 'none';
  editingTrainId = null;
  selectedCopyTrainId = null;

  listEl.innerHTML = '<p class="hint">Loading your trains…</p>';

  try {
    const cacheFresh = !trainsDirty && (Date.now() - trainsCacheTime < TRAINS_CACHE_TTL) && copyTrainsCache.length > 0;

    let myTrains = [];
    if (cacheFresh) {
      // Use existing caches – zero reads
      myTrains = copyTrainsCache.filter(t => t.createdBy === currentUser.uid);
    } else {
      // Load my trains + all trains (for copy) in parallel
      const [mySnap, allSnap] = await Promise.all([
        db.collection('trains').where('createdBy', '==', currentUser.uid).get(),
        db.collection('trains').limit(100).get()
      ]);

      copyTrainsCache = allSnap.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => {
          const nameA = (a.name || '').toLowerCase();
          const nameB = (b.name || '').toLowerCase();
          if (nameA !== nameB) return nameA.localeCompare(nameB);
          return (a.createdByNickname || '').localeCompare(b.createdByNickname || '');
        });

      myTrains = mySnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      trainsCacheTime = Date.now();
      trainsDirty = false;
    }

    // Prefer trainCount from user cache when available
    const count = (currentUserData && typeof currentUserData.trainCount === 'number')
      ? currentUserData.trainCount
      : myTrains.length;

    if (statusEl) {
      statusEl.innerHTML = `Your trains: <strong>${count} / ${MAX_TRAINS_PER_PLAYER}</strong>`;
    }
    if (createBtn) {
      createBtn.style.display = count >= MAX_TRAINS_PER_PLAYER ? 'none' : 'inline-block';
      createBtn.onclick = () => showBuilderForm(null);
    }

    // Sort my trains newest first
    const docs = myTrains.slice().sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() || 0;
      const tb = b.createdAt?.toMillis?.() || 0;
      return tb - ta;
    });

    let html = '';

    // ── Copy existing train section ──
    html += `
      <div class="copy-train-section">
        <h3 style="color:#00ff88;margin:0 0 6px;font-size:16px;">📋 Copy an existing train</h3>
        <p class="hint" style="margin-bottom:10px;">Search by train name or player, then copy it. The copy is yours — edit freely.</p>
        <div class="searchable-select" id="copy-train-search">
          <input type="text" class="searchable-input" id="copy-train-input"
            placeholder="Type train name or player…"
            autocomplete="off"
            onfocus="openSearchableDropdown(this)"
            oninput="filterSearchableDropdown(this)"
            onblur="delayedCloseSearchable(this)">
          <div class="searchable-dropdown" id="copy-train-dropdown" style="display:none;"></div>
        </div>
        <button type="button" class="btn-small" id="copy-train-btn" style="margin-top:10px;"
          onclick="copySelectedTrain()" ${count >= MAX_TRAINS_PER_PLAYER ? 'disabled' : ''}>
          Copy to my trains
        </button>
        ${count >= MAX_TRAINS_PER_PLAYER
          ? '<p class="hint" style="margin-top:6px;">You already have the maximum of 6 trains.</p>'
          : ''}
      </div>
    `;

    if (docs.length === 0) {
      html += '<p class="hint" style="margin-top:18px;">You have no trains yet. Create one or copy an existing train above!</p>';
    } else {
      html += '<p class="hint" style="margin-top:18px;margin-bottom:10px;">Your trains:</p>';
      docs.forEach(t => {
        // t is already a plain object { id, ...data }
        const bodyTags = (t.bodyParts || []).map(b => `<span>${escapeHtml(b)}</span>`).join('');
        const attrName = String(t.name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        html += `
          <div class="train-card" data-id="${t.id}">
            <div class="train-card-header">
              <div class="train-name">${escapeHtml(t.name)}</div>
            </div>
            <div class="train-meta">${(t.exercises || []).length} exercises</div>
            <div class="train-bodyparts">${bodyTags || '—'}</div>
            <div class="train-actions">
              <button type="button" class="btn-small" onclick="editTrain('${t.id}')">Edit</button>
              <button type="button" class="btn-small btn-danger" onclick="deleteTrain('${t.id}', '${attrName}')">Delete</button>
            </div>
          </div>
        `;
      });
    }

    listEl.innerHTML = html;
    // Populate the copy dropdown options
    renderCopyTrainDropdown('');
  } catch (e) {
    console.error('loadBuilder error:', e);
    listEl.innerHTML = '<p class="hint">Could not load trains. Check console / Firestore rules.</p>';
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function editTrain(trainId) {
  try {
    // Prefer cache
    let data = allTrainsCache.find(t => t.id === trainId)
            || copyTrainsCache.find(t => t.id === trainId);
    if (!data) {
      const doc = await db.collection('trains').doc(trainId).get();
      if (!doc.exists) {
        await showAlert('Train not found.');
        return;
      }
      data = { id: doc.id, ...doc.data() };
    }
    if (data.createdBy !== currentUser.uid) {
      await showAlert('You can only edit your own trains.');
      return;
    }
    showBuilderForm({ id: trainId, ...data });
  } catch (e) {
    console.error('editTrain error:', e);
    await showAlert('Error loading train.');
  }
}

async function deleteTrain(trainId, name) {
  if (!(await showConfirm(`Delete train "${name}"?\n\nThis cannot be undone.`))) return;

  try {
    // Prefer cache for ownership check
    let data = allTrainsCache.find(t => t.id === trainId)
            || copyTrainsCache.find(t => t.id === trainId);
    if (!data) {
      const doc = await db.collection('trains').doc(trainId).get();
      if (!doc.exists) {
        await showAlert('Train already deleted.');
        trainsDirty = true;
        loadBuilder();
        return;
      }
      data = doc.data();
    }
    if (data.createdBy !== currentUser.uid) {
      await showAlert('You can only delete your own trains.');
      return;
    }

    // Delete train + decrement trainCount in one batch
    const batch = db.batch();
    batch.delete(db.collection('trains').doc(trainId));
    const userRef = db.collection('users').doc(currentUser.uid);
    // Use increment(-1). Client UI already prevents going below 0,
    // and the security rule treats missing/negative gracefully via the check.
    batch.update(userRef, {
      trainCount: firebase.firestore.FieldValue.increment(-1)
    });
    await batch.commit();

    // Keep local caches consistent
    if (currentUserData && typeof currentUserData.trainCount === 'number') {
      currentUserData.trainCount = Math.max(0, currentUserData.trainCount - 1);
    }
    trainsDirty = true;
    allTrainsCache = allTrainsCache.filter(t => t.id !== trainId);
    copyTrainsCache = copyTrainsCache.filter(t => t.id !== trainId);

    await showAlert('Train deleted.');
    loadBuilder();
  } catch (e) {
    console.error('deleteTrain error:', e);
    await showAlert('Error deleting train.');
  }
}

/**
 * Show the create / edit form.
 * trainData = null → create new
 * trainData = { id, name, bodyParts, exercises } → edit
 */
function showBuilderForm(trainData) {
  const formEl = document.getElementById('builder-form');
  const listEl = document.getElementById('builder-my-trains');
  const createBtn = document.getElementById('builder-create-btn');
  if (!formEl) return;

  // Only set editing id when we truly have an existing train id (not a copy)
  editingTrainId = (trainData && trainData.id) ? trainData.id : null;

  // Hide list + create button while editing
  if (listEl) listEl.style.display = 'none';
  if (createBtn) createBtn.style.display = 'none';

  const isEdit = !!editingTrainId;
  const isCopy = !!(trainData && !trainData.id);
  const nameVal = trainData ? escapeHtml(trainData.name) : '';
  const selectedParts = new Set(trainData ? (trainData.bodyParts || []) : []);
  const exercises = trainData ? (trainData.exercises || []) : [];

  // Body part chips
  let bodyHtml = '';
  getBodyPartOptions().forEach(part => {
    const checked = selectedParts.has(part) ? 'checked' : '';
    const selClass = selectedParts.has(part) ? 'selected' : '';
    bodyHtml += `
      <label class="bodypart-chip ${selClass}">
        <input type="checkbox" value="${part}" ${checked} onchange="this.parentElement.classList.toggle('selected', this.checked)">
        ${part}
      </label>
    `;
  });

  // Exercise rows
  let exHtml = '';
  if (exercises.length === 0) {
    // Start with 3 empty rows for convenience
    for (let i = 0; i < MIN_EXERCISES_PER_TRAIN; i++) {
      exHtml += buildExerciseRowHtml(i, null);
    }
  } else {
    exercises.forEach((ex, i) => {
      exHtml += buildExerciseRowHtml(i, ex);
    });
  }

  const formTitle = isEdit ? 'Edit Train' : (isCopy ? 'Copy Train (edit then save)' : 'New Train');
  formEl.innerHTML = `
    <h3 style="color:#ffff00;margin-top:0;">${formTitle}</h3>
    <div class="builder-field">
      <label for="train-name">Train name</label>
      <input type="text" id="train-name" maxlength="40" placeholder="e.g. Push Strength" value="${nameVal}">
    </div>
    <div class="builder-field">
      <label>Body parts focus (tags)</label>
      <div class="bodypart-grid" id="train-bodyparts">${bodyHtml}</div>
    </div>
    <div class="builder-field">
      <label>Exercises (min ${MIN_EXERCISES_PER_TRAIN}, max ${MAX_EXERCISES_PER_TRAIN}) — order matters</label>
      <div id="train-exercises-list">${exHtml}</div>
      <button type="button" class="btn-small" id="add-exercise-btn" onclick="addExerciseRow()">+ Add Exercise</button>
    </div>
    <div style="text-align:center;margin-top:16px;">
      <button type="button" class="btn-secondary btn-small" onclick="cancelBuilderForm()">Cancel</button>
      <button type="button" id="save-train-btn" onclick="saveTrain()">${isEdit ? 'Save Changes' : 'Save Train'}</button>
    </div>
  `;
  formEl.style.display = 'block';
  renumberExerciseRows();
}

function buildExerciseRowHtml(index, data) {
  const isCardio = data && (data.type === 'cardio' || isCardioExercise(data.exercise));
  const selectedName = data && data.exercise ? data.exercise : '';
  const displayVal = selectedName ? escapeHtml(exerciseLabel(selectedName)) : '';

  const setsVal = data && !isCardio ? (data.sets || 3) : 3;
  const repsVal = data && !isCardio ? (data.suggestedReps || 10) : 10;
  const kmVal = data && isCardio ? (data.suggestedKm || 5) : 5;
  const notesVal = data && data.notes ? escapeHtml(data.notes) : '';

  // Type-specific inputs
  let typeInputs;
  if (selectedName && isCardio) {
    typeInputs = `
      <label style="font-size:13px;color:#88ff88;">Suggested km</label>
      <input type="number" class="ex-km" min="0.1" step="0.1" max="100" value="${kmVal}" style="width:90px;">
    `;
  } else if (selectedName) {
    typeInputs = `
      <label style="font-size:13px;color:#88ff88;">Sets</label>
      <input type="number" class="ex-sets" min="1" max="20" value="${setsVal}" style="width:70px;">
      <label style="font-size:13px;color:#88ff88;">Suggested reps</label>
      <input type="number" class="ex-reps" min="1" max="100" value="${repsVal}" style="width:70px;">
    `;
  } else {
    typeInputs = '';
  }

  return `
    <div class="exercise-row" data-index="${index}">
      <div class="exercise-row-header">
        <span>Exercise #${index + 1}</span>
        <div class="exercise-row-actions">
          <button type="button" class="btn-small btn-move" title="Move up" onclick="moveExerciseRow(this, -1)">▲</button>
          <button type="button" class="btn-small btn-move" title="Move down" onclick="moveExerciseRow(this, 1)">▼</button>
          <button type="button" class="btn-small btn-danger" onclick="removeExerciseRow(this)">Remove</button>
        </div>
      </div>
      <div class="row-inputs">
        <div class="searchable-select ex-searchable">
          <input type="text" class="searchable-input ex-name-input"
            placeholder="Type to search or scroll…"
            autocomplete="off"
            value="${displayVal}"
            onfocus="openSearchableDropdown(this)"
            oninput="filterSearchableDropdown(this)"
            onblur="delayedCloseSearchable(this)">
          <input type="hidden" class="ex-name" value="${escapeHtml(selectedName)}">
          <div class="searchable-dropdown" style="display:none;"></div>
        </div>
        <span class="ex-type-inputs">${typeInputs}</span>
      </div>
      <div class="ex-notes-row">
        <label style="font-size:13px;color:#88ff88;">Note (optional, max 100)</label>
        <input type="text" class="ex-notes" maxlength="100" placeholder="Tip or instruction for other players…" value="${notesVal}">
      </div>
    </div>
  `;
}

/** When the player picks a different exercise, switch between strength / cardio inputs */
function onExerciseTypeChange(name, row) {
  if (!row) return;
  const container = row.querySelector('.ex-type-inputs');
  if (!container) return;

  if (!name) {
    container.innerHTML = '';
    return;
  }

  if (isCardioExercise(name)) {
    container.innerHTML = `
      <label style="font-size:13px;color:#88ff88;">Suggested km</label>
      <input type="number" class="ex-km" min="0.1" step="0.1" max="100" value="5" style="width:90px;">
    `;
  } else {
    container.innerHTML = `
      <label style="font-size:13px;color:#88ff88;">Sets</label>
      <input type="number" class="ex-sets" min="1" max="20" value="3" style="width:70px;">
      <label style="font-size:13px;color:#88ff88;">Suggested reps</label>
      <input type="number" class="ex-reps" min="1" max="100" value="10" style="width:70px;">
    `;
  }
}

// ─── Searchable select helpers ─────────────────────────────

function openSearchableDropdown(input) {
  const wrap = input.closest('.searchable-select');
  if (!wrap) return;
  const dropdown = wrap.querySelector('.searchable-dropdown');
  if (!dropdown) return;

  if (wrap.id === 'copy-train-search' || wrap.closest('#copy-train-search') || input.id === 'copy-train-input') {
    renderCopyTrainDropdown(input.value);
  } else {
    renderExerciseDropdown(wrap, input.value);
  }
  dropdown.style.display = 'block';
}

function filterSearchableDropdown(input) {
  const wrap = input.closest('.searchable-select');
  if (!wrap) return;

  // Clear the hidden value while typing (must re-select from list)
  const hidden = wrap.querySelector('.ex-name');
  if (hidden) hidden.value = '';
  if (input.id === 'copy-train-input') selectedCopyTrainId = null;

  openSearchableDropdown(input);
}

function delayedCloseSearchable(input) {
  // Delay so click on a dropdown item still registers
  setTimeout(() => {
    const wrap = input.closest('.searchable-select');
    if (!wrap) return;
    const dropdown = wrap.querySelector('.searchable-dropdown');
    if (dropdown) dropdown.style.display = 'none';
  }, 180);
}

function renderExerciseDropdown(wrap, filterText) {
  const dropdown = wrap.querySelector('.searchable-dropdown');
  if (!dropdown) return;

  const q = (filterText || '').toLowerCase().trim()
    .replace(/[🏋️🏃]/g, '')
    .trim();
  const names = getExerciseNames();
  const filtered = q
    ? names.filter(n => n.toLowerCase().includes(q))
    : names;

  if (filtered.length === 0) {
    dropdown.innerHTML = '<div class="searchable-empty">No exercises found</div>';
    return;
  }

  let html = '';
  filtered.forEach(name => {
    const icon = exerciseIcon(name);
    html += `
      <div class="searchable-option" data-value="${escapeHtml(name)}"
        onmousedown="event.preventDefault(); selectExerciseOption(this)">
        <span class="opt-name">${escapeHtml(name)}</span>
        <span class="opt-icon">${icon}</span>
      </div>
    `;
  });
  dropdown.innerHTML = html;
}

function selectExerciseOption(el) {
  const wrap = el.closest('.searchable-select');
  if (!wrap) return;
  const name = el.dataset.value || '';
  const input = wrap.querySelector('.ex-name-input');
  const hidden = wrap.querySelector('.ex-name');
  const dropdown = wrap.querySelector('.searchable-dropdown');

  if (input) input.value = exerciseLabel(name);
  if (hidden) hidden.value = name;
  if (dropdown) dropdown.style.display = 'none';

  const row = wrap.closest('.exercise-row');
  onExerciseTypeChange(name, row);
}

function renderCopyTrainDropdown(filterText) {
  const dropdown = document.getElementById('copy-train-dropdown');
  if (!dropdown) return;

  const q = (filterText || '').toLowerCase().trim();
  const filtered = q
    ? copyTrainsCache.filter(t => {
        const name = (t.name || '').toLowerCase();
        const nick = (t.createdByNickname || '').toLowerCase();
        return name.includes(q) || nick.includes(q) || `${name} ${nick}`.includes(q);
      })
    : copyTrainsCache;

  if (filtered.length === 0) {
    dropdown.innerHTML = '<div class="searchable-empty">No trains found</div>';
    return;
  }

  let html = '';
  filtered.forEach(t => {
    const label = `${t.name || 'Untitled'} · by ${t.createdByNickname || 'Unknown'}`;
    html += `
      <div class="searchable-option" data-id="${t.id}"
        data-label="${escapeHtml(label)}"
        onmousedown="event.preventDefault(); selectCopyTrainOption(this)">
        <span class="opt-name">${escapeHtml(t.name || 'Untitled')}</span>
        <span class="opt-meta">by ${escapeHtml(t.createdByNickname || 'Unknown')}</span>
      </div>
    `;
  });
  dropdown.innerHTML = html;
}

function selectCopyTrainOption(el) {
  selectedCopyTrainId = el.dataset.id || null;
  const input = document.getElementById('copy-train-input');
  const dropdown = document.getElementById('copy-train-dropdown');
  if (input) input.value = el.dataset.label || '';
  if (dropdown) dropdown.style.display = 'none';
}

/**
 * Copy the selected train into the builder form as a NEW independent train.
 * Opens the create form pre-filled so the player can edit before saving.
 */
async function copySelectedTrain() {
  if (!currentUser) return;
  if (!selectedCopyTrainId) {
    await showAlert('Please select a train to copy (type or pick from the list).');
    return;
  }

  try {
    // Enforce max trains using in-memory trainCount when available
    const currentCount = (currentUserData && typeof currentUserData.trainCount === 'number')
      ? currentUserData.trainCount
      : copyTrainsCache.filter(t => t.createdBy === currentUser.uid).length;
    if (currentCount >= MAX_TRAINS_PER_PLAYER) {
      await showAlert(`You already have ${MAX_TRAINS_PER_PLAYER} trains. Delete one first.`);
      return;
    }

    // Prefer cache; only hit network if the train is not in cache
    let data = copyTrainsCache.find(t => t.id === selectedCopyTrainId)
             || allTrainsCache.find(t => t.id === selectedCopyTrainId);
    if (!data) {
      const doc = await db.collection('trains').doc(selectedCopyTrainId).get();
      if (!doc.exists) {
        await showAlert('That train no longer exists.');
        return;
      }
      data = { id: doc.id, ...doc.data() };
    }

    const exercises = (data.exercises || []).map(ex => ({ ...ex })); // shallow clone
    const bodyParts = [...(data.bodyParts || [])];
    const baseName = data.name || 'Train';
    const copyName = baseName.length > 32 ? baseName.slice(0, 32) + '…' : baseName;
    const newName = `${copyName} (copy)`;

    // Open form as NEW train (no id) — independent from the original
    showBuilderForm({
      name: newName,
      bodyParts,
      exercises
      // no id → treated as create
    });
  } catch (e) {
    console.error('copySelectedTrain error:', e);
    await showAlert('Error loading train to copy.');
  }
}

function addExerciseRow() {
  const list = document.getElementById('train-exercises-list');
  if (!list) return;
  const rows = list.querySelectorAll('.exercise-row');
  if (rows.length >= MAX_EXERCISES_PER_TRAIN) {
    showAlert(`Maximum ${MAX_EXERCISES_PER_TRAIN} exercises per train.`);
    return;
  }
  const idx = rows.length;
  list.insertAdjacentHTML('beforeend', buildExerciseRowHtml(idx, null));
  // Re-number headers
  renumberExerciseRows();
}

function removeExerciseRow(btn) {
  const row = btn.closest('.exercise-row');
  if (!row) return;
  const list = document.getElementById('train-exercises-list');
  const rows = list ? list.querySelectorAll('.exercise-row') : [];
  if (rows.length <= MIN_EXERCISES_PER_TRAIN) {
    showAlert(`Minimum ${MIN_EXERCISES_PER_TRAIN} exercises required.`);
    return;
  }
  row.remove();
  renumberExerciseRows();
}

/**
 * Move an exercise row up (dir = -1) or down (dir = 1).
 * DOM order is the saved train order; numbers are rewritten after the swap.
 */
function moveExerciseRow(btn, dir) {
  const row = btn.closest('.exercise-row');
  const list = document.getElementById('train-exercises-list');
  if (!row || !list) return;

  const rows = Array.from(list.querySelectorAll('.exercise-row'));
  const index = rows.indexOf(row);
  const targetIndex = index + dir;
  if (index < 0 || targetIndex < 0 || targetIndex >= rows.length) return;

  const neighbor = rows[targetIndex];
  if (dir === -1) {
    list.insertBefore(row, neighbor);
  } else {
    list.insertBefore(neighbor, row);
  }
  renumberExerciseRows();
}

function renumberExerciseRows() {
  const list = document.getElementById('train-exercises-list');
  if (!list) return;
  const rows = list.querySelectorAll('.exercise-row');
  rows.forEach((row, i) => {
    row.dataset.index = i;
    const header = row.querySelector('.exercise-row-header span');
    if (header) header.textContent = `Exercise #${i + 1}`;

    const upBtn = row.querySelector('.btn-move[title="Move up"]');
    const downBtn = row.querySelector('.btn-move[title="Move down"]');
    if (upBtn) upBtn.disabled = (i === 0);
    if (downBtn) downBtn.disabled = (i === rows.length - 1);
  });
}

function cancelBuilderForm() {
  const formEl = document.getElementById('builder-form');
  const listEl = document.getElementById('builder-my-trains');
  if (formEl) formEl.style.display = 'none';
  if (listEl) listEl.style.display = 'block';
  editingTrainId = null;
  loadBuilder(); // restores create button visibility
}

async function saveTrain() {
  if (!currentUser) return;

  const nameInput = document.getElementById('train-name');
  const name = nameInput ? nameInput.value.trim() : '';
  if (!name) {
    await showAlert('Please enter a train name.');
    return;
  }
  if (name.length > 40) {
    await showAlert('Name is too long (max 40 characters).');
    return;
  }

  // Body parts
  const bodyParts = [];
  document.querySelectorAll('#train-bodyparts input[type="checkbox"]:checked').forEach(cb => {
    bodyParts.push(cb.value);
  });

  // Exercises
  const exerciseRows = document.querySelectorAll('#train-exercises-list .exercise-row');
  if (exerciseRows.length < MIN_EXERCISES_PER_TRAIN) {
    await showAlert(`You need at least ${MIN_EXERCISES_PER_TRAIN} exercises.`);
    return;
  }
  if (exerciseRows.length > MAX_EXERCISES_PER_TRAIN) {
    await showAlert(`Maximum ${MAX_EXERCISES_PER_TRAIN} exercises.`);
    return;
  }

  const exercises = [];
  for (const row of exerciseRows) {
    // Prefer hidden value (set when user picks from searchable list)
    const hidden = row.querySelector('input.ex-name');
    let exercise = hidden ? hidden.value.trim() : '';
    // Fallback: try to match typed text against known exercise names
    if (!exercise) {
      const typed = (row.querySelector('.ex-name-input')?.value || '')
        .replace(/[🏋️🏃]/g, '')
        .trim();
      if (typed) {
        const match = getExerciseNames().find(n => n.toLowerCase() === typed.toLowerCase());
        if (match) exercise = match;
      }
    }
    const notesInp = row.querySelector('.ex-notes');
    const notes = notesInp ? notesInp.value.trim() : '';

    if (!exercise) {
      await showAlert('Please select an exercise for every row (pick from the list).');
      return;
    }
    if (notes.length > 100) {
      await showAlert(`Note for "${exercise}" is too long (max 100 characters).`);
      return;
    }

    if (isCardioExercise(exercise)) {
      const kmInp = row.querySelector('.ex-km');
      const suggestedKm = kmInp ? parseFloat(kmInp.value) : NaN;
      if (isNaN(suggestedKm) || suggestedKm <= 0) {
        await showAlert(`Invalid suggested kilometers for "${exercise}".`);
        return;
      }
      const entry = { exercise, type: 'cardio', suggestedKm };
      if (notes) entry.notes = notes;
      exercises.push(entry);
    } else {
      const setsInp = row.querySelector('.ex-sets');
      const repsInp = row.querySelector('.ex-reps');
      const sets = setsInp ? parseInt(setsInp.value, 10) : 0;
      const suggestedReps = repsInp ? parseInt(repsInp.value, 10) : 0;

      if (isNaN(sets) || sets < 1) {
        await showAlert(`Invalid sets for "${exercise}".`);
        return;
      }
      if (isNaN(suggestedReps) || suggestedReps < 1) {
        await showAlert(`Invalid suggested reps for "${exercise}".`);
        return;
      }
      const entry = { exercise, type: 'strength', sets, suggestedReps };
      if (notes) entry.notes = notes;
      exercises.push(entry);
    }
  }

  try {
    // Check max trains when creating – use in-memory trainCount when available
    if (!editingTrainId) {
      const currentCount = (currentUserData && typeof currentUserData.trainCount === 'number')
        ? currentUserData.trainCount
        : copyTrainsCache.filter(t => t.createdBy === currentUser.uid).length;
      if (currentCount >= MAX_TRAINS_PER_PLAYER) {
        await showAlert(`You already have ${MAX_TRAINS_PER_PLAYER} trains. Delete one first.`);
        return;
      }
    }

    // Unique name per player (case-insensitive) – use local cache first
    const nameLower = name.toLowerCase();
    const myCached = copyTrainsCache.filter(t => t.createdBy === currentUser.uid);
    let duplicate = myCached.some(t => t.id !== editingTrainId && (t.name || '').toLowerCase() === nameLower);

    // If cache is empty / dirty we still do a lightweight check only when needed
    if (!duplicate && (trainsDirty || myCached.length === 0)) {
      const nameCheck = await db.collection('trains')
        .where('createdBy', '==', currentUser.uid)
        .get();
      nameCheck.forEach(doc => {
        if (doc.id === editingTrainId) return;
        if ((doc.data().name || '').toLowerCase() === nameLower) duplicate = true;
      });
    }
    if (duplicate) {
      await showAlert('You already have a train with this name. Choose a different name.');
      return;
    }

    const nickname = await getCurrentNickname();
    const payload = {
      name,
      bodyParts,
      exercises,
      createdBy: currentUser.uid,
      createdByNickname: nickname,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };

    if (editingTrainId) {
      await db.collection('trains').doc(editingTrainId).update(payload);
      // Update local caches
      const updateIn = (arr) => {
        const idx = arr.findIndex(t => t.id === editingTrainId);
        if (idx !== -1) arr[idx] = { ...arr[idx], ...payload };
      };
      updateIn(allTrainsCache);
      updateIn(copyTrainsCache);
      trainsDirty = true;
      await showAlert('Train updated!');
    } else {
      // Create train + increment trainCount in one batch
      // so the security rule (max 6) stays accurate
      payload.createdAt = firebase.firestore.FieldValue.serverTimestamp();
      const batch = db.batch();
      const newTrainRef = db.collection('trains').doc(); // auto-id
      batch.set(newTrainRef, payload);
      const userRef = db.collection('users').doc(currentUser.uid);
      batch.update(userRef, {
        trainCount: firebase.firestore.FieldValue.increment(1)
      });
      await batch.commit();

      // Keep local state consistent
      if (currentUserData && typeof currentUserData.trainCount === 'number') {
        currentUserData.trainCount += 1;
      }
      const newTrain = { id: newTrainRef.id, ...payload };
      allTrainsCache.unshift(newTrain);
      copyTrainsCache.push(newTrain);
      trainsDirty = true;
      await showAlert('Train created! It is now available for every player.');
    }

    cancelBuilderForm();
  } catch (e) {
    console.error('saveTrain error:', e);
    await showAlert('Error saving train: ' + e.message);
  }
}

// ─── TRAINS TAB (use a train) ──────────────────────────────

async function loadTrainsList() {
  const listEl = document.getElementById('trains-list');
  const sessionEl = document.getElementById('trains-session');
  if (!listEl) return;

  // Reset session view + close any open demo
  closeAnyOpenDemo();
  if (sessionEl) {
    sessionEl.style.display = 'none';
    sessionEl.innerHTML = '';
  }
  currentTrainSession = null;
  selectedBodyFilter = null;
  listEl.style.display = 'block';
  listEl.innerHTML = '<p class="hint">Loading trains…</p>';

  try {
    const cacheFresh = !trainsDirty && (Date.now() - trainsCacheTime < TRAINS_CACHE_TTL) && allTrainsCache.length > 0;

    if (!cacheFresh) {
      // Prefer ordered query; fall back to unordered if index missing
      let snap;
      try {
        snap = await db.collection('trains').orderBy('createdAt', 'desc').limit(80).get();
      } catch (orderErr) {
        console.warn('orderBy createdAt failed, falling back:', orderErr);
        snap = await db.collection('trains').limit(80).get();
      }

      // Cache all trains (sorted newest first)
      allTrainsCache = snap.docs
        .map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => {
          const ta = a.createdAt?.toMillis?.() || 0;
          const tb = b.createdAt?.toMillis?.() || 0;
          return tb - ta;
        });

      // Keep copyTrainsCache in sync when we fetch from Trains tab
      if (copyTrainsCache.length === 0 || trainsDirty) {
        copyTrainsCache = allTrainsCache.slice().sort((a, b) => {
          const nameA = (a.name || '').toLowerCase();
          const nameB = (b.name || '').toLowerCase();
          if (nameA !== nameB) return nameA.localeCompare(nameB);
          return (a.createdByNickname || '').localeCompare(b.createdByNickname || '');
        });
      }

      trainsCacheTime = Date.now();
      trainsDirty = false;
    }

    renderTrainsFilterAndList();
  } catch (e) {
    console.error('loadTrainsList error:', e);
    listEl.innerHTML = '<p class="hint">Could not load trains. Check console / Firestore rules.</p>';
  }
}

/** Render body-part filter chips + the matching train cards */
function renderTrainsFilterAndList() {
  const listEl = document.getElementById('trains-list');
  if (!listEl) return;

  if (allTrainsCache.length === 0) {
    listEl.innerHTML = '<p class="hint">No trains created yet. Go to the Builder tab and make one!</p>';
    return;
  }

  // Body parts that are actually used on at least one train
  const usedParts = new Set();
  allTrainsCache.forEach(t => {
    (t.bodyParts || []).forEach(p => usedParts.add(p));
  });

  // Always show Full Body; then other used tags (order from getBodyPartOptions)
  const filterParts = getBodyPartOptions().filter(p =>
    p === 'Full Body' || usedParts.has(p)
  );

  let html = `
    <div class="body-filter-section">
      <p class="hint" style="margin-bottom:10px;">1. Select the body part you want to train:</p>
      <div class="body-filter-grid" id="body-filter-grid">
  `;

  filterParts.forEach(part => {
    const active = selectedBodyFilter === part ? 'active' : '';
    html += `<button type="button" class="body-filter-chip ${active}" onclick="selectBodyFilter('${escapeHtml(part)}')">${escapeHtml(part)}</button>`;
  });

  // "All" chip
  const allActive = selectedBodyFilter === '__all__' ? 'active' : '';
  html += `<button type="button" class="body-filter-chip ${allActive}" onclick="selectBodyFilter('__all__')">All</button>`;

  html += `
      </div>
    </div>
    <div id="trains-filtered-list">
  `;

  if (!selectedBodyFilter) {
    html += `<p class="hint">Select a body part above to see the available trains.</p>`;
  } else {
    const filtered = selectedBodyFilter === '__all__'
      ? allTrainsCache
      : allTrainsCache.filter(t => (t.bodyParts || []).includes(selectedBodyFilter));

    if (filtered.length === 0) {
      html += `<p class="hint">No trains tagged with "${escapeHtml(selectedBodyFilter)}".</p>`;
    } else {
      html += `<p class="hint" style="margin-bottom:12px;">2. Choose a train:</p>`;
      filtered.forEach(t => {
        const bodyTags = (t.bodyParts || []).map(b => `<span>${escapeHtml(b)}</span>`).join('');
        const exCount = (t.exercises || []).length;
        html += `
          <div class="train-card">
            <div class="train-card-header">
              <div class="train-name">${escapeHtml(t.name)}</div>
            </div>
            <div class="train-meta">by ${escapeHtml(t.createdByNickname || 'Unknown')} · ${exCount} exercises</div>
            <div class="train-bodyparts">${bodyTags || '—'}</div>
            <div class="train-actions">
              <button type="button" class="btn-small" onclick="startTrainSession('${t.id}')">Use this train</button>
            </div>
          </div>
        `;
      });
    }
  }

  html += `</div>`;
  listEl.innerHTML = html;
}

function selectBodyFilter(part) {
  selectedBodyFilter = part; // body part name, or '__all__'
  renderTrainsFilterAndList();
}

async function startTrainSession(trainId) {
  try {
    // Prefer cache to avoid a read
    let train = allTrainsCache.find(t => t.id === trainId)
             || copyTrainsCache.find(t => t.id === trainId);
    if (!train) {
      const doc = await db.collection('trains').doc(trainId).get();
      if (!doc.exists) {
        await showAlert('This train no longer exists.');
        loadTrainsList();
        return;
      }
      train = { id: doc.id, ...doc.data() };
    }
    if (!train.exercises || train.exercises.length < MIN_EXERCISES_PER_TRAIN) {
      await showAlert('This train is incomplete.');
      return;
    }

    closeAnyOpenDemo();
    currentTrainSession = train;

    const listEl = document.getElementById('trains-list');
    const sessionEl = document.getElementById('trains-session');
    if (listEl) listEl.style.display = 'none';
    if (!sessionEl) return;

    let html = `
      <div class="stats" style="text-align:center;">
        <strong>${escapeHtml(train.name)}</strong><br>
        <span style="font-size:13px;color:#88ff88;">by ${escapeHtml(train.createdByNickname || 'Unknown')}</span>
      </div>
      <p class="hint" style="text-align:center;">Fill the values for every exercise, then confirm.</p>
    `;

    train.exercises.forEach((ex, exIdx) => {
      const isCardio = ex.type === 'cardio' || isCardioExercise(ex.exercise);
      const icon = isCardio ? ' 🏃' : ' 🏋️';
      const noteHtml = ex.notes
        ? `<div class="session-note">📝 ${escapeHtml(ex.notes)}</div>`
        : '';
      html += `
        <div class="session-exercise" data-ex-index="${exIdx}" data-type="${isCardio ? 'cardio' : 'strength'}">
          <div class="session-exercise-title">
            <span class="title-text">${exIdx + 1}. ${escapeHtml(ex.exercise)}${icon}</span>
            <button type="button" class="btn-small demo-btn"
                    data-demo-ex="${exIdx}"
                    data-exercise="${escapeHtml(ex.exercise)}">Demo</button>
          </div>
          <div class="demo-container" data-demo-container="${exIdx}" style="display: none;" aria-live="polite"></div>
          ${noteHtml}
      `;

      if (isCardio) {
        const suggested = ex.suggestedKm != null ? ex.suggestedKm : 5;
        html += `
          <div class="session-set-row">
            <span class="session-set-label">Distance</span>
            <input type="number" class="set-km" placeholder="km" step="0.1" min="0.1" data-ex="${exIdx}">
            <span class="session-suggested">suggested ${suggested} km</span>
          </div>
        `;
      } else {
        const sets = ex.sets || 1;
        for (let s = 1; s <= sets; s++) {
          html += `
            <div class="session-set-row" data-set="${s}">
              <span class="session-set-label">Set ${s}</span>
              <input type="number" class="set-weight" placeholder="kg" step="0.5" min="0" data-ex="${exIdx}" data-set="${s}">
              <input type="number" class="set-reps" placeholder="reps" min="1" data-ex="${exIdx}" data-set="${s}">
              <span class="session-suggested">suggested ${ex.suggestedReps || 10} reps</span>
            </div>
          `;
        }
      }
      html += `</div>`;
    });

    html += `
      <div class="session-total" id="session-preview-xp"></div>
      <div class="session-actions">
        <button type="button" class="btn-secondary" onclick="cancelTrainSession()">Cancel</button>
        <button type="button" id="confirm-train-btn" onclick="confirmTrainSession()">CONFIRM TRAIN 💪</button>
      </div>
    `;

    sessionEl.innerHTML = html;
    sessionEl.style.display = 'block';

    // Live XP preview
    sessionEl.querySelectorAll('.set-weight, .set-reps, .set-km').forEach(inp => {
      inp.addEventListener('input', updateSessionXpPreview);
    });

    // Wire Demo buttons inside the train session (only one open at a time)
    sessionEl.querySelectorAll('.demo-btn[data-demo-ex]').forEach(btn => {
      btn.addEventListener('click', () => {
        const exIdx = btn.getAttribute('data-demo-ex');
        const exercise = btn.getAttribute('data-exercise');
        const container = sessionEl.querySelector(`.demo-container[data-demo-container="${exIdx}"]`);
        if (!container || !exercise) return;
        const key = `train:${exIdx}:${exercise}`;
        toggleExerciseDemo(key, exercise, container, btn);
      });
    });
  } catch (e) {
    console.error('startTrainSession error:', e);
    await showAlert('Error starting train.');
  }
}

function updateSessionXpPreview() {
  if (!currentTrainSession) return;
  const preview = document.getElementById('session-preview-xp');
  if (!preview) return;

  let total = 0;
  currentTrainSession.exercises.forEach((ex, exIdx) => {
    const isCardio = ex.type === 'cardio' || isCardioExercise(ex.exercise);

    if (isCardio) {
      const kmEl = document.querySelector(`.set-km[data-ex="${exIdx}"]`);
      const km = kmEl ? parseFloat(kmEl.value) : NaN;
      if (!isNaN(km) && km > 0) {
        const coeff = cardioCoefficients[ex.exercise] ?? 0.05;
        total += Math.floor(coeff * km * 20000);
      }
    } else {
      const sets = ex.sets || 1;
      for (let s = 1; s <= sets; s++) {
        const wEl = document.querySelector(`.set-weight[data-ex="${exIdx}"][data-set="${s}"]`);
        const rEl = document.querySelector(`.set-reps[data-ex="${exIdx}"][data-set="${s}"]`);
        const weight = wEl ? parseFloat(wEl.value) : NaN;
        const reps = rEl ? parseInt(rEl.value, 10) : NaN;
        if (!isNaN(weight) && !isNaN(reps) && reps >= 1) {
          const factor = exerciseFactors[ex.exercise] ?? 0.1;
          total += Math.floor(reps * Math.pow(weight * factor, 2));
        }
      }
    }
  });
  preview.textContent = total > 0 ? `Estimated XP if confirmed: +${total}` : '';
}

function cancelTrainSession() {
  closeAnyOpenDemo();
  currentTrainSession = null;
  const sessionEl = document.getElementById('trains-session');
  if (sessionEl) {
    sessionEl.style.display = 'none';
    sessionEl.innerHTML = '';
  }
  loadTrainsList();
}

async function confirmTrainSession() {
  if (!currentUser || !currentTrainSession) return;

  const train = currentTrainSession;
  // Each entry: { type, exercise, weight?, reps?, kilometers?, xpGain, muscleGains }
  const setsToLog = [];

  // Collect & validate every exercise / set
  for (let exIdx = 0; exIdx < train.exercises.length; exIdx++) {
    const ex = train.exercises[exIdx];
    const isCardio = ex.type === 'cardio' || isCardioExercise(ex.exercise);

    if (isCardio) {
      const kmEl = document.querySelector(`.set-km[data-ex="${exIdx}"]`);
      const km = kmEl ? parseFloat(kmEl.value) : NaN;

      if (isNaN(km) || km <= 0) {
        await showAlert(`Please fill a valid distance (km) for:\n${ex.exercise}`);
        return;
      }

      const coeff = cardioCoefficients[ex.exercise] ?? 0.05;
      const xpGain = Math.floor(coeff * km * 20000);
      const muscleGains = { Cardio: xpGain };

      setsToLog.push({
        type: 'cardio',
        exercise: ex.exercise,
        kilometers: km,
        xpGain,
        muscleGains
      });
    } else {
      const sets = ex.sets || 1;
      for (let s = 1; s <= sets; s++) {
        const wEl = document.querySelector(`.set-weight[data-ex="${exIdx}"][data-set="${s}"]`);
        const rEl = document.querySelector(`.set-reps[data-ex="${exIdx}"][data-set="${s}"]`);
        const weight = wEl ? parseFloat(wEl.value) : NaN;
        const reps = rEl ? parseInt(rEl.value, 10) : NaN;

        if (isNaN(weight) || weight < 0 || isNaN(reps) || reps < 1) {
          await showAlert(`Please fill valid weight and reps for:\n${ex.exercise} — Set ${s}`);
          return;
        }

        const factor = exerciseFactors[ex.exercise] ?? 0.1;
        const xpGain = Math.floor(reps * Math.pow(weight * factor, 2));
        const muscleMap = exerciseMuscles[ex.exercise] || {};
        const muscleGains = {};
        for (const [muscle, pct] of Object.entries(muscleMap)) {
          muscleGains[muscle] = Math.floor(xpGain * (pct / 100));
        }

        setsToLog.push({
          type: 'strength',
          exercise: ex.exercise,
          weight,
          reps,
          xpGain,
          muscleGains
        });
      }
    }
  }

  if (setsToLog.length === 0) {
    await showAlert('No sets to log.');
    return;
  }

  const totalXP = setsToLog.reduce((sum, s) => sum + s.xpGain, 0);

  // Confirm dialog
  const confirmMsg =
    `Confirm this train?\n\n` +
    `${train.name}\n` +
    `${setsToLog.length} entries\n` +
    `Total +${totalXP} XP\n\n` +
    `Click OK to save all, or Cancel to go back.`;
  if (!(await showConfirm(confirmMsg))) return;

  // Disable button to prevent double-submit
  const btn = document.getElementById('confirm-train-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving…';
  }

  try {
    const userRef = db.collection('users').doc(currentUser.uid);

    // Prefer in-memory cache
    let data = currentUserData;
    if (!data) {
      const doc = await userRef.get();
      if (!doc.exists) {
        await showAlert('User data not found.');
        return;
      }
      data = doc.data();
    }

    // Aggregate XP & muscles
    let totalXpGain = 0;
    const totalMuscleGains = {};
    setsToLog.forEach(s => {
      totalXpGain += s.xpGain;
      for (const [m, g] of Object.entries(s.muscleGains)) {
        totalMuscleGains[m] = (totalMuscleGains[m] || 0) + g;
      }
    });

    let newXP = (data.xp || 0) + totalXpGain;
    let newLevel = data.level || 1;
    while (newXP >= calculateCumulativeXP(newLevel) + newLevel * 1000) {
      newLevel++;
    }

    const strengthGain = Math.floor(totalXpGain / 30);
    const newStrength = Math.floor((data.strength || 10) + strengthGain);

    // Lifetime muscles
    const updatedMuscles = { ...(data.muscles || emptyMuscles()) };
    for (const [m, g] of Object.entries(totalMuscleGains)) {
      updatedMuscles[m] = (updatedMuscles[m] || 0) + g;
    }

    // Daily / weekly
    const today = getTodayString();
    const weekStart = getWeekStartString();

    let dailyXP = data.dailyXP || 0;
    if (data.lastDailyReset !== today) dailyXP = 0;
    dailyXP += totalXpGain;

    let weeklyXP = data.weeklyXP || 0;
    let currentWeeklyMuscles = data.weeklyMuscles || emptyMuscles();
    if (data.lastWeeklyReset !== weekStart) {
      weeklyXP = 0;
      currentWeeklyMuscles = emptyMuscles();
    }
    weeklyXP += totalXpGain;

    const updatedWeeklyMuscles = { ...currentWeeklyMuscles };
    for (const [m, g] of Object.entries(totalMuscleGains)) {
      updatedWeeklyMuscles[m] = (updatedWeeklyMuscles[m] || 0) + g;
    }

    const addedSets = setsToLog.length;
    const newSetCount = (typeof data.setCount === 'number' ? data.setCount : 0) + addedSets;

    await userRef.update({
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP,
      lastDailyReset: today,
      weeklyXP,
      lastWeeklyReset: weekStart,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    });

    // Update in-memory cache
    currentUserData = {
      ...data,
      xp: newXP,
      level: newLevel,
      strength: newStrength,
      dailyXP,
      lastDailyReset: today,
      weeklyXP,
      lastWeeklyReset: weekStart,
      muscles: updatedMuscles,
      weeklyMuscles: updatedWeeklyMuscles,
      setCount: newSetCount
    };

    // Save every entry to history (with trainName)
    const setsRef = userRef.collection('sets');
    const batch = db.batch();

    setsToLog.forEach(s => {
      const ref = setsRef.doc();
      if (s.type === 'cardio') {
        batch.set(ref, {
          type: 'cardio',
          exercise: s.exercise,
          kilometers: s.kilometers,
          xp: s.xpGain,
          trainName: train.name,
          trainId: train.id,
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      } else {
        batch.set(ref, {
          exercise: s.exercise,
          weight: s.weight,
          reps: s.reps,
          xp: s.xpGain,
          trainName: train.name,
          trainId: train.id,
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      }
    });
    await batch.commit();

    // Smart prune: only read the excess oldest documents
    await pruneOldSets(userRef, newSetCount);

    // Keep public leaderboard in sync
    await syncLeaderboard(currentUser.uid, currentUserData);

    // Success message
    let muscleMsg = Object.entries(totalMuscleGains)
      .filter(([, g]) => g > 0)
      .map(([m, g]) => `${m} +${g}`)
      .join(', ');

    await showAlert(
      `✅ Train completed!\n\n` +
      `${train.name}\n` +
      `+${totalXpGain} XP\n` +
      (muscleMsg ? `(${muscleMsg})` : '')
    );

    // Refresh the profile button text
    const profileBtn = document.getElementById('profile-btn');
    if (profileBtn) {
      profileBtn.textContent = `👤 ${currentUserData.nickname || 'Profile'} · Lv ${newLevel}`;
    }

    // Clear session and go back to list
    currentTrainSession = null;
    cancelTrainSession();

  } catch (e) {
    console.error('confirmTrainSession error:', e);
    await showAlert('Error saving train: ' + e.message);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'CONFIRM TRAIN 💪';
    }
  }
}


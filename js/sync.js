// ── Compte et synchronisation (V2) ─────────────────────────────
//
// Sans compte : rien ne change, tout reste dans le localStorage (V2-01).
// Connecté : les 3 jeux de données (profils, crédits, biens) sont copiés tels
// quels dans la table user_data (une ligne par compte, isolée par RLS).
//
// Règles (backlog V2) :
//   - rien n'est envoyé tant qu'un premier chargement du compte n'a pas réussi
//     sur cet appareil (V2-07, évite qu'un appareil vide écrase le compte)
//   - la dernière sauvegarde gagne (V2-07)
//   - déconnexion = données locales effacées (V2-05, V2-08)
//   - 1re connexion avec des données locales : choix explicite (V2-04)
//
// État persistant (clé nestimate_sync) : { userId, remoteAt, dirty, editedAt }
//   remoteAt : updated_at serveur de la dernière version reçue ou envoyée
//   dirty    : modifications locales pas encore envoyées
//
// Chargé après biens.js. Si la librairie Supabase (CDN) ne charge pas,
// l'app reste utilisable sans compte.

const SB_URL = 'https://azwayllgjtkxloxflgkw.supabase.co';
const SB_KEY = 'sb_publishable_xfbMNPJFexGcHrNs1PO-iA_BLSLUNBb';   // clé publique : protégée par RLS
const SYNC_KEYS = { profiles: 'nestimate_profiles', credits: 'nestimate_credits', biens: 'nestimate_biens' };
const LS_SYNC = 'nestimate_sync';
const LS_OLD_KEYS = ['nestimate_v2'];
const PUSH_DELAY_MS = 2000;
const RETRY_DELAY_MS = 30000;

let _sy_sb = null;
let _sy_session = null;
let _sy_loadedOk = false;     // un chargement du compte a réussi sur cette page
let _sy_snap = null;          // empreinte des données au dernier état synchronisé
let _sy_pushTimer = null;
let _sy_pushing = false;
let _sy_syncStatus = 'anon';  // anon | ok | pending | error | offline
let _sy_authView = 'login';

// ── Utilitaires ───────────────────────────────────────────────

function _sy_syncState() {
  try { return JSON.parse(localStorage.getItem(LS_SYNC)) || {}; } catch (e) { return {}; }
}
function _sy_setSyncState(patch) {
  const s = Object.assign(_sy_syncState(), patch);
  try { localStorage.setItem(LS_SYNC, JSON.stringify(s)); } catch (e) {}
  return s;
}

// JSON à clés triées : la base (jsonb) ne conserve pas l'ordre des clés
function _sy_canon(v) {
  if (Array.isArray(v)) return '[' + v.map(_sy_canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + _sy_canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

function _sy_localData() {
  const d = {};
  for (const [col, key] of Object.entries(SYNC_KEYS)) {
    try { d[col] = JSON.parse(localStorage.getItem(key)); } catch (e) { d[col] = null; }
    if (d[col] === undefined) d[col] = null;
  }
  return d;
}
function _sy_pick(row) {
  const d = {};
  for (const col of Object.keys(SYNC_KEYS)) d[col] = row ? (row[col] ?? null) : null;
  return d;
}
function _sy_hasData(d) {
  if (!d) return false;
  const p = d.profiles;
  return !!((p && p.list && Object.keys(p.list).length) ||
            (Array.isArray(d.credits) && d.credits.length) ||
            (Array.isArray(d.biens) && d.biens.length));
}
function _sy_describe(d) {
  const n = (x, one, many) => x + ' ' + (x > 1 ? many : one);
  const p = d.profiles && d.profiles.list ? Object.keys(d.profiles.list).length : 0;
  const c = Array.isArray(d.credits) ? d.credits.length : 0;
  const b = Array.isArray(d.biens) ? d.biens.length : 0;
  return [n(p, 'profil', 'profils'), n(c, 'crédit', 'crédits'), n(b, 'bien', 'biens')].join(', ');
}

function _sy_writeLocal(d) {
  for (const [col, key] of Object.entries(SYNC_KEYS)) {
    if (d[col] == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(d[col]));
  }
  LS_OLD_KEYS.forEach(k => localStorage.removeItem(k));
}
function _sy_clearLocal() {
  Object.values(SYNC_KEYS).forEach(k => localStorage.removeItem(k));
  LS_OLD_KEYS.forEach(k => localStorage.removeItem(k));
  localStorage.removeItem(LS_SYNC);
}

// Message à afficher après un rechargement de page
function _sy_flash(msg) { try { sessionStorage.setItem('nestimate_flash', msg); } catch (e) {} }
function _sy_reloadWith(msg) { if (msg) _sy_flash(msg); location.reload(); }

// ── Échanges avec le serveur ──────────────────────────────────

async function _sy_fetchRow() {
  return _sy_sb.from('user_data').select('profiles,credits,biens,updated_at').maybeSingle();
}

async function _sy_push() {
  if (!_sy_session || !_sy_loadedOk || _sy_pushing) return;
  clearTimeout(_sy_pushTimer);
  _sy_pushing = true;
  _sy_setStatus('pending');
  const d = _sy_localData();
  const { data, error } = await _sy_sb.from('user_data')
    .upsert({ user_id: _sy_session.user.id, ...d })
    .select('updated_at').single();
  _sy_pushing = false;
  if (error) {
    _sy_setStatus('error');
    _sy_pushTimer = setTimeout(_sy_push, RETRY_DELAY_MS);
    return false;
  }
  _sy_snap = _sy_canon(d);
  _sy_setSyncState({ remoteAt: data.updated_at, dirty: false, editedAt: null });
  // Des saisies ont pu arriver pendant l'envoi
  if (_sy_canon(_sy_localData()) !== _sy_snap) { _sy_markDirty(); return true; }
  _sy_setStatus('ok');
  return true;
}

function _sy_markDirty() {
  _sy_setSyncState({ dirty: true, editedAt: new Date().toISOString() });
  _sy_setStatus('pending');
  clearTimeout(_sy_pushTimer);
  _sy_pushTimer = setTimeout(_sy_push, PUSH_DELAY_MS);
}

// Appelé par saveCredits / saveBiens / _saveProfiles à chaque écriture locale.
// refresh() réécrit le profil en permanence : seul un contenu différent compte.
function syncNotify() {
  if (!_sy_session || !_sy_loadedOk) return;
  if (_sy_canon(_sy_localData()) === _sy_snap) return;
  _sy_markDirty();
}

function _sy_applyRemote(row, msg) {
  _sy_writeLocal(_sy_pick(row));
  _sy_setSyncState({ remoteAt: row.updated_at, dirty: false, editedAt: null });
  _sy_reloadWith(msg);
}

// Chargement du compte (démarrage, retour sur l'onglet, retour du réseau)
async function _sy_pull() {
  if (!_sy_session) return;
  // La librairie réessaie seule en cas d'échec réseau : si le compte tarde, on prévient
  const slow = !_sy_loadedOk ? setTimeout(() => { if (!_sy_loadedOk && _sy_session) _sy_setStatus('offline'); }, 4000) : null;
  const { data, error } = await _sy_fetchRow();
  clearTimeout(slow);
  if (error) {
    _sy_setStatus(_sy_loadedOk ? 'error' : 'offline');
    return;
  }
  const st = _sy_syncState();
  const remoteAt = data ? data.updated_at : null;
  const changedElsewhere = !!remoteAt && remoteAt !== st.remoteAt;

  if (!_sy_loadedOk) {
    if (changedElsewhere) {
      // Dernière sauvegarde gagne : modifs locales non envoyées plus récentes que le compte ?
      const localNewer = st.dirty && st.editedAt && Date.parse(st.editedAt) > Date.parse(remoteAt);
      if (!localNewer) { _sy_applyRemote(data); return; }
    }
    _sy_loadedOk = true;
    const local = _sy_localData();
    if (!data || _sy_canon(local) !== _sy_canon(_sy_pick(data))) { _sy_snap = null; await _sy_push(); }
    else { _sy_snap = _sy_canon(local); _sy_setSyncState({ dirty: false, editedAt: null }); _sy_setStatus('ok'); }
    return;
  }
  // Déjà chargé : on prend la version du compte si elle a changé ailleurs
  // et qu'il n'y a rien en attente ici
  if (changedElsewhere && !st.dirty && !_sy_pushing) _sy_applyRemote(data);
  else if (!st.dirty) _sy_setStatus('ok');
}

// ── Connexion ─────────────────────────────────────────────────

// Session valide côté serveur ? (compte supprimé depuis un autre appareil → non)
async function _sy_checkUser() {
  const { error } = await _sy_sb.auth.getUser();
  if (!error) return 'ok';
  return (error.status >= 400 && error.status < 500) ? 'invalid' : 'offline';
}

async function _sy_boot() {
  const { data: { session } } = await _sy_sb.auth.getSession();
  if (!session) { _sy_setStatus('anon'); return; }
  if (_sy_recoveryPending) return;   // le lien « mot de passe oublié » est traité à part
  const st = _sy_syncState();
  _sy_session = session;
  _sy_setStatus('pending');
  const check = await _sy_checkUser();
  if (check === 'invalid') {
    await _sy_sb.auth.signOut({ scope: 'local' });
    _sy_session = null;
    if (st.dirty) {
      // userId conservé : si la même personne se reconnecte, ses modifications sont reprises (V2-07)
      _sy_setStatus('anon');
      _sy_showAuth('expired');
    } else {
      _sy_clearLocal();
      _sy_reloadWith('Votre session a expiré ou le compte n\'existe plus : les données de cet appareil ont été retirées.');
    }
    return;
  }
  if (st.userId !== session.user.id) { await _sy_onLoggedIn(session); return; }
  await _sy_pull();
}

// Après une connexion (formulaire, lien de confirmation, nouveau mot de passe)
async function _sy_onLoggedIn(session) {
  _sy_session = session;
  const st = _sy_syncState();
  if (st.userId === session.user.id) { _sy_closeAuth(); await _sy_pull(); return; }

  const { data, error } = await _sy_fetchRow();
  if (error) {
    _sy_showAuth('loginError', 'Connexion réussie, mais impossible de récupérer votre compte. Réessayez dans un instant.');
    await _sy_sb.auth.signOut({ scope: 'local' });
    _sy_session = null;
    return;
  }
  const local = _sy_localData();
  // Données laissées par un AUTRE compte (session expirée sans déconnexion) : jamais importées
  const foreign = !!st.userId && st.userId !== session.user.id;
  if (!_sy_hasData(local) || foreign) {
    _sy_setSyncState({ userId: session.user.id, remoteAt: null, dirty: false, editedAt: null });
    if (data && _sy_hasData(_sy_pick(data))) { _sy_applyRemote(data, 'Connecté : vos données ont été chargées.'); return; }
    _sy_loadedOk = true;
    _sy_closeAuth();
    await _sy_push();
    return;
  }
  // Données locales d'une session anonyme (ou d'un autre compte) : choix explicite
  _sy_pendingImport = { data, local };
  _sy_showAuth(data && _sy_hasData(_sy_pick(data)) ? 'importConflict' : 'importEmpty');
}

let _sy_pendingImport = null;
let _sy_recoveryPending = false;

async function _sy_importLocal() {
  const { data } = _sy_pendingImport || {};
  _sy_setSyncState({ userId: _sy_session.user.id, remoteAt: data ? data.updated_at : null, dirty: false, editedAt: null });
  _sy_loadedOk = true;
  _sy_snap = null;
  const ok = await _sy_push();
  if (!ok) { _sy_showAuth('importError'); return; }
  _sy_pendingImport = null;
  _sy_closeAuth();
  _sy_flashNow('Données de cet appareil enregistrées dans votre compte.');
}

function _sy_useAccount() {
  const { data } = _sy_pendingImport || {};
  _sy_setSyncState({ userId: _sy_session.user.id, remoteAt: null, dirty: false, editedAt: null });
  if (data) { _sy_applyRemote(data, 'Connecté : les données de votre compte ont été chargées.'); return; }
  _sy_writeLocal({ profiles: null, credits: null, biens: null });
  _sy_setSyncState({ remoteAt: null });
  _sy_reloadWith('Connecté. Les données de cet appareil ont été retirées.');
}

async function _sy_cancelLogin() {
  await _sy_sb.auth.signOut({ scope: 'local' });
  _sy_session = null;
  _sy_pendingImport = null;
  _sy_setStatus('anon');
  _sy_closeAuth();
}

async function logoutAccount(force) {
  if (!_sy_session) return;
  if (!force && _sy_syncState().dirty) {
    const ok = await _sy_push();
    if (!ok) { _sy_showAuth('logoutUnsent'); return; }
  }
  await _sy_sb.auth.signOut({ scope: 'local' });
  _sy_clearLocal();
  _sy_reloadWith('Déconnecté : les données ont été retirées de cet appareil.');
}

async function deleteAccount() {
  const btn = G('authDeleteBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Suppression…'; }
  const { error } = await _sy_sb.rpc('delete_my_account');
  if (error) { _sy_showAuth('deleteError'); return; }
  await _sy_sb.auth.signOut({ scope: 'local' });
  _sy_clearLocal();
  _sy_reloadWith('Votre compte et toutes vos données ont été supprimés.');
}

function exportData() {
  const payload = { app: 'Nestimate', exportedAt: new Date().toISOString(), ..._localData() };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'nestimate-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ── Formulaires ───────────────────────────────────────────────

function _sy_authMsg(err) {
  const code = err && (err.code || '');
  const status = err && err.status;
  if (status === 429 || code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit')
    return 'Trop de tentatives. Réessayez dans quelques minutes.';
  if (code === 'email_not_confirmed') return 'Confirmez d\'abord votre adresse avec le lien reçu par email.';
  if (code === 'weak_password') return 'Mot de passe trop faible : 12 caractères minimum.';
  if (code === 'user_already_exists' || code === 'email_exists')
    return 'Un compte existe déjà avec cet email. Connectez-vous, ou utilisez « Mot de passe oublié ».';
  if (code === 'invalid_credentials') return 'Email ou mot de passe incorrect.';
  if (!status) return 'Serveur injoignable. Vérifiez votre connexion.';
  return 'Une erreur est survenue. Réessayez.';
}

function _sy_formVals() {
  return { email: (G('authEmail')?.value || '').trim(), password: G('authPassword')?.value || '' };
}
function _sy_formError(msg) { const el = G('authError'); if (el) el.textContent = msg || ''; }
function _sy_busy(on) { const b = G('authSubmit'); if (b) { b.disabled = on; b.style.opacity = on ? .6 : 1; } }

async function submitLogin() {
  const { email, password } = _sy_formVals();
  if (!email || !password) { _sy_formError('Renseignez votre email et votre mot de passe.'); return; }
  _sy_busy(true);
  const { data, error } = await _sy_sb.auth.signInWithPassword({ email, password });
  _sy_busy(false);
  if (error) { _sy_formError(_sy_authMsg(error)); return; }
  await _sy_onLoggedIn(data.session);
}

async function submitSignup() {
  const { email, password } = _sy_formVals();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { _sy_formError('Adresse email invalide.'); return; }
  if (password.length < 12) { _sy_formError('Le mot de passe doit faire au moins 12 caractères.'); return; }
  _sy_busy(true);
  const { data, error } = await _sy_sb.auth.signUp({
    email, password, options: { emailRedirectTo: location.origin + location.pathname }
  });
  _sy_busy(false);
  if (error) { _sy_formError(_sy_authMsg(error)); return; }
  if (data.session) { await _sy_onLoggedIn(data.session); return; }
  _sy_showAuth('checkEmail', email);
}

async function submitReset() {
  const { email } = _sy_formVals();
  if (!email) { _sy_formError('Renseignez votre email.'); return; }
  _sy_busy(true);
  const { error } = await _sy_sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
  _sy_busy(false);
  if (error && error.status === 429) { _sy_formError(_sy_authMsg(error)); return; }
  // Même message que le compte existe ou non (V2-02b)
  _sy_showAuth('resetSent', email);
}

async function submitNewPassword() {
  const { password } = _sy_formVals();
  if (password.length < 12) { _sy_formError('Le mot de passe doit faire au moins 12 caractères.'); return; }
  _sy_busy(true);
  const { data, error } = await _sy_sb.auth.updateUser({ password });
  _sy_busy(false);
  if (error) { _sy_formError(_sy_authMsg(error)); return; }
  _sy_recoveryPending = false;
  const { data: { session } } = await _sy_sb.auth.getSession();
  _sy_flashNow('Mot de passe modifié.');
  await _sy_onLoggedIn(session || data.session);
}

// ── Affichage ─────────────────────────────────────────────────

const _sy_STATUS_LABEL = {
  anon:    'Se connecter',
  ok:      'Synchronisé',
  pending: 'Synchronisation…',
  error:   'Non synchronisé',
  offline: 'Compte injoignable',
};

function _sy_setStatus(s) {
  _sy_syncStatus = s;
  const btn = G('accountBtn');
  if (btn) {
    btn.dataset.status = s;
    G('accountBtnLabel').textContent = _sy_STATUS_LABEL[s] || '';
    btn.title = s === 'anon' ? 'Sauvegarder pour retrouver vos données sur vos autres appareils'
      : s === 'error' ? 'Nouvel essai automatique'
      : s === 'offline' ? 'Compte injoignable : vos saisies ne sont pas encore envoyées'
      : (_sy_session ? _sy_session.user.email : '');
  }
  const banner = G('syncBanner');
  if (banner) {
    banner.style.display = s === 'offline' ? '' : 'none';
  }
  if (_sy_authView === 'account' && G('authModal')?.classList.contains('open')) _sy_renderAuth();
}

function _sy_flashNow(msg) {
  const el = G('syncFlash');
  if (!el) return;
  el.textContent = msg;
  el.style.display = '';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.display = 'none'; }, 5000);
}

function openAccount() {
  if (!_sy_sb) { _sy_showAuth('unavailable'); return; }
  _sy_showAuth(_sy_session && _sy_loadedOk ? 'account' : _sy_session ? 'offlineAccount' : 'login');
}

let _sy_authArg = null;
function _sy_showAuth(view, arg) {
  _sy_authView = view;
  _sy_authArg = arg;
  _sy_renderAuth();
  G('authModal').classList.add('open');
  setTimeout(() => { const f = G('authEmail') || G('authPassword'); if (f) f.focus(); }, 60);
}
function _sy_closeAuth() { G('authModal')?.classList.remove('open'); }

// Fermeture par l'utilisateur : interdite pendant un choix d'import (il faut choisir ou annuler)
function closeAuthModal() {
  if (_sy_authView === 'importEmpty' || _sy_authView === 'importConflict' || _sy_authView === 'newPassword') return;
  _sy_closeAuth();
}

function _sy_privacyNote() {
  return `<p class="auth-note">Avec un compte, vos simulations sont copiées chez Supabase (serveurs à Francfort, UE),
    uniquement pour les retrouver sur vos autres appareils. Sans compte, rien ne quitte cet appareil.
    Vous pouvez exporter vos données ou supprimer votre compte à tout moment.</p>`;
}

function _sy_renderAuth() {
  const box = G('authBody');
  if (!box) return;
  const v = _sy_authView;
  const email = _sy_authArg ? escHtml(_sy_authArg) : '';
  const fields = (pwLabel, autocomplete) => `
    <label class="auth-label" for="authEmail">Email</label>
    <input id="authEmail" type="email" autocomplete="email" class="auth-input">
    ${pwLabel ? `<label class="auth-label" for="authPassword">${pwLabel}</label>
    <input id="authPassword" type="password" autocomplete="${autocomplete}" class="auth-input">` : ''}`;
  const err = '<p id="authError" class="auth-error"></p>';
  const link = (label, fn) => `<button type="button" class="auth-link" onclick="${fn}">${label}</button>`;
  let h = '';

  if (v === 'login' || v === 'expired') {
    h = `<h3>Se connecter</h3>
      ${v === 'expired' ? '<p class="auth-warn">Votre session a expiré. Reconnectez-vous : vos modifications non envoyées sont conservées sur cet appareil.</p>'
        : '<p class="auth-sub">Retrouvez vos profils, crédits et biens sur tous vos appareils.</p>'}
      <form onsubmit="event.preventDefault();submitLogin()">${fields('Mot de passe', 'current-password')}${err}
      <button id="authSubmit" class="prof-btn auth-main">Se connecter</button></form>
      <div class="auth-links">${link('Mot de passe oublié ?', "_sy_showAuth('reset')")}${link('Créer un compte', "_sy_showAuth('signup')")}</div>
      ${_sy_privacyNote()}`;
  } else if (v === 'signup') {
    h = `<h3>Créer un compte</h3>
      <form onsubmit="event.preventDefault();submitSignup()">${fields('Mot de passe (12 caractères minimum)', 'new-password')}${err}
      <button id="authSubmit" class="prof-btn auth-main">Créer mon compte</button></form>
      <div class="auth-links">${link('J\'ai déjà un compte', "_sy_showAuth('login')")}</div>
      ${_sy_privacyNote()}`;
  } else if (v === 'checkEmail') {
    h = `<h3>Vérifiez votre boîte mail</h3>
      <p class="auth-sub">Si aucun compte n'existait pour <strong>${email}</strong>, un lien de confirmation vient d'y être envoyé.
      Ouvrez-le sur cet appareil pour activer votre compte. Pensez aux courriers indésirables.</p>
      <div class="auth-links">${link('Retour à la connexion', "_sy_showAuth('login')")}</div>`;
  } else if (v === 'reset') {
    h = `<h3>Mot de passe oublié</h3>
      <p class="auth-sub">Nous vous envoyons un lien pour choisir un nouveau mot de passe.</p>
      <form onsubmit="event.preventDefault();submitReset()">${fields('', '')}${err}
      <button id="authSubmit" class="prof-btn auth-main">Envoyer le lien</button></form>
      <div class="auth-links">${link('Retour à la connexion', "_sy_showAuth('login')")}</div>`;
  } else if (v === 'resetSent') {
    h = `<h3>Lien envoyé</h3>
      <p class="auth-sub">Si un compte existe pour <strong>${email}</strong>, un email avec un lien vient d'être envoyé.
      Le lien expire au bout d'une heure. Pensez aux courriers indésirables.</p>
      <div class="auth-links">${link('Retour à la connexion', "_sy_showAuth('login')")}</div>`;
  } else if (v === 'newPassword') {
    h = `<h3>Nouveau mot de passe</h3>
      <form onsubmit="event.preventDefault();submitNewPassword()">
      <label class="auth-label" for="authPassword">Nouveau mot de passe (12 caractères minimum)</label>
      <input id="authPassword" type="password" autocomplete="new-password" class="auth-input">${err}
      <button id="authSubmit" class="prof-btn auth-main">Enregistrer</button></form>`;
  } else if (v === 'importEmpty') {
    h = `<h3>Reprendre les données de cet appareil ?</h3>
      <p class="auth-sub">Cet appareil contient : <strong>${_sy_describe(_sy_pendingImport.local)}</strong>. Votre compte est vide.</p>
      <div class="auth-choices">
        <button class="prof-btn auth-main" onclick="_sy_importLocal()">Enregistrer dans mon compte</button>
        <button class="prof-btn prof-btn-outline auth-main" onclick="_sy_useAccount()">Ne pas importer</button>
      </div>
      <p class="auth-note">« Ne pas importer » retire ces données de l'appareil. ${link('Les télécharger d\'abord', 'exportData()')}</p>
      <div class="auth-links">${link('Annuler la connexion', '_sy_cancelLogin()')}</div>`;
  } else if (v === 'importConflict') {
    h = `<h3>Quelles données garder ?</h3>
      <p class="auth-sub">Votre compte contient déjà : <strong>${_sy_describe(_sy_pick(_sy_pendingImport.data))}</strong>.<br>
      Cet appareil contient : <strong>${_sy_describe(_sy_pendingImport.local)}</strong>.<br>Les deux ne sont pas fusionnés.</p>
      <div class="auth-choices">
        <button class="prof-btn prof-btn-outline auth-main" onclick="_sy_useAccount()">Garder les données du compte</button>
        <button class="prof-btn prof-btn-outline auth-main" onclick="_sy_importLocal()">Remplacer le compte par cet appareil</button>
      </div>
      <p class="auth-note">Les données non retenues sont effacées. ${link('Télécharger celles de cet appareil d\'abord', 'exportData()')}</p>
      <div class="auth-links">${link('Annuler la connexion', '_sy_cancelLogin()')}</div>`;
  } else if (v === 'importError') {
    h = `<h3>Envoi impossible</h3>
      <p class="auth-warn">Vos données n'ont pas pu être enregistrées dans le compte. Elles restent sur cet appareil.</p>
      <div class="auth-choices"><button class="prof-btn auth-main" onclick="_sy_importLocal()">Réessayer</button></div>
      <div class="auth-links">${link('Annuler la connexion', '_sy_cancelLogin()')}</div>`;
  } else if (v === 'account' || v === 'offlineAccount') {
    const s = _sy_STATUS_LABEL[_sy_syncStatus] || '';
    h = `<h3>Mon compte</h3>
      <p class="auth-sub">${_sy_session ? escHtml(_sy_session.user.email) : ''}</p>
      <div class="popup-row"><span>Synchronisation</span><strong class="sync-state" data-status="${_sy_syncStatus}">${s}</strong></div>
      ${v === 'offlineAccount' ? '<p class="auth-warn">Votre compte n\'a pas pu être chargé. Vos saisies ne sont pas encore envoyées, et seront remplacées si le compte a été modifié ailleurs entre-temps.</p>' : ''}
      <div class="auth-choices">
        <button class="prof-btn prof-btn-outline auth-main" onclick="exportData()">Exporter mes données (JSON)</button>
        <button class="prof-btn auth-main" onclick="logoutAccount()">Se déconnecter</button>
      </div>
      <p class="auth-note">La déconnexion retire vos données de cet appareil. Elles restent dans votre compte.</p>
      <div class="auth-links">${link('Supprimer mon compte', "_sy_showAuth('delete')")}</div>`;
  } else if (v === 'logoutUnsent') {
    h = `<h3>Modifications non envoyées</h3>
      <p class="auth-warn">Vos dernières modifications n'ont pas pu être envoyées. Si vous vous déconnectez, elles seront perdues.</p>
      <div class="auth-choices">
        <button class="prof-btn prof-btn-outline auth-main" onclick="exportData()">Télécharger mes données</button>
        <button class="prof-btn auth-main auth-danger" onclick="logoutAccount(true)">Se déconnecter quand même</button>
      </div>
      <div class="auth-links">${link('Rester connecté', "_sy_showAuth('account')")}</div>`;
  } else if (v === 'delete') {
    h = `<h3>Supprimer mon compte</h3>
      <p class="auth-warn">Seront supprimés définitivement : votre email, vos profils, vos crédits et vos biens, sur le serveur et sur cet appareil. C'est irréversible.</p>
      <div class="auth-choices">
        <button class="prof-btn prof-btn-outline auth-main" onclick="exportData()">Exporter mes données d'abord</button>
        <button id="authDeleteBtn" class="prof-btn auth-main auth-danger" onclick="deleteAccount()">Supprimer définitivement</button>
      </div>
      <div class="auth-links">${link('Annuler', "_sy_showAuth('account')")}</div>`;
  } else if (v === 'deleteError') {
    h = `<h3>Suppression impossible</h3>
      <p class="auth-warn">Rien n'a été supprimé. Vérifiez votre connexion et réessayez.</p>
      <div class="auth-links">${link('Retour', "_sy_showAuth('account')")}</div>`;
  } else if (v === 'loginError') {
    h = `<h3>Connexion</h3><p class="auth-warn">${escHtml(_sy_authArg || '')}</p>
      <div class="auth-links">${link('Retour à la connexion', "_sy_showAuth('login')")}</div>`;
  } else if (v === 'unavailable') {
    h = `<h3>Compte indisponible</h3>
      <p class="auth-sub">Le service de compte n'a pas pu être chargé (connexion ou bloqueur). Vous pouvez continuer sans compte : vos données restent sur cet appareil.</p>`;
  }
  box.innerHTML = h;
}

// ── Démarrage ─────────────────────────────────────────────────

(function initSync() {
  const flash = (() => { try { const m = sessionStorage.getItem('nestimate_flash'); sessionStorage.removeItem('nestimate_flash'); return m; } catch (e) { return null; } })();
  if (flash) _sy_flashNow(flash);

  if (!window.supabase || !window.supabase.createClient) { _sy_setStatus('anon'); return; }
  _sy_sb = window.supabase.createClient(SB_URL, SB_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' }
  });

  _sy_sb.auth.onAuthStateChange((event) => {
    if (event === 'PASSWORD_RECOVERY') {
      _sy_recoveryPending = true;
      setTimeout(() => _sy_showAuth('newPassword'), 0);
    }
  });

  _sy_setStatus('anon');
  _sy_boot().catch(() => _sy_setStatus(_sy_session ? 'offline' : 'anon'));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !_sy_session) return;
    if (_sy_syncState().dirty && _sy_loadedOk) _sy_push(); else _sy_pull();
  });
  window.addEventListener('online', () => {
    if (!_sy_session) return;
    if (_sy_syncState().dirty && _sy_loadedOk) _sy_push(); else _sy_pull();
  });
  // Dernière chance d'envoyer avant de quitter la page
  window.addEventListener('pagehide', () => { if (_sy_session && _sy_loadedOk && _sy_syncState().dirty) _sy_push(); });
})();

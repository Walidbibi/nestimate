// ── Storage ────────────────────────────────────────────────────

const LS_CREDITS = 'nestimate_credits';
let _credits = [];

function saveCredits() {
  try { localStorage.setItem(LS_CREDITS, JSON.stringify(_credits)); } catch(e) {}
  if (typeof syncNotify === 'function') syncNotify();
}

function loadCredits() {
  try {
    const raw = localStorage.getItem(LS_CREDITS);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const needsSave = parsed.some(c => c.format !== 2);
    _credits = parsed.map(_migrateCredit);
    if (needsSave) saveCredits();
  } catch(e) { _credits = []; }
}

// ── Mois : 'YYYY-MM' ↔ index entier (année × 12 + mois) ─────────

function _ymIdx(ym) {
  if (!ym) return null;
  const [y, m] = String(ym).split('-').map(Number);
  return (y && m) ? y * 12 + (m - 1) : null;
}
function _idxYm(i)  { return Math.floor(i / 12) + '-' + String(i % 12 + 1).padStart(2, '0'); }
function _idxFr(i)  { return String(i % 12 + 1).padStart(2, '0') + '/' + Math.floor(i / 12); }
function _nowIdx()  { const d = new Date(); return d.getFullYear() * 12 + d.getMonth(); }

// ── Modèle (format 2) ──────────────────────────────────────────
//
// Un crédit = une ou plusieurs lignes de prêt. Chaque ligne part de ce que
// l'emprunteur lit sur son relevé, jamais du montant d'origine :
//   crd            capital restant dû au mois `refDate`, après l'échéance de ce mois
//   rate           taux nominal annuel (%)
//   refDate        'YYYY-MM' — mois de saisie du CRD
//   initialAmount  montant emprunté à l'origine (facultatif, affichage seul)
//   paliers        [{ mensualite, endDate: 'YYYY-MM' }] — dates de fin croissantes.
//                  La dernière endDate = date de dernière échéance.
//                  Différé total = palier à 0 € (le CRD grossit des intérêts),
//                  différé partiel = palier égal aux intérêts (CRD stable).
// Pourquoi : avec un différé total, le CRD ne se déduit plus du montant
// initial ; le CRD saisi, lui, est toujours juste.

function _palierEnd(p) { return _ymIdx(p.endDate); }

function _ligneLastIdx(l) {
  return (l.paliers || []).reduce((mx, p) => Math.max(mx, _palierEnd(p) ?? -Infinity), -Infinity);
}

// Palier qui s'applique à l'échéance du mois `mIdx`
function _palierFor(l, mIdx) {
  for (const p of (l.paliers || [])) {
    const e = _palierEnd(p);
    if (e !== null && e >= mIdx) return p;
  }
  return null;
}

// Simule la ligne de refDate jusqu'à `toIdx` inclus (sans forcer le solde final)
function _simulateLigne(l, toIdx) {
  const r    = (parseFloat(l.rate) || 0) / 100 / 12;
  const ref  = _ymIdx(l.refDate) ?? _nowIdx();
  const last = _ligneLastIdx(l);
  let bal = parseFloat(l.crd) || 0, interest = 0, payoffIdx = null;
  for (let m = ref + 1; m <= Math.min(toIdx, last); m++) {
    const p = _palierFor(l, m);
    const i = bal * r;
    interest += i;
    bal = bal + i - (parseFloat(p.mensualite) || 0);
    if (bal <= 0.005) { bal = 0; payoffIdx = m; break; }
  }
  return { bal, interest, payoffIdx };
}

// État d'une ligne au mois `atIdx` (défaut : ce mois-ci, échéance du mois payée)
function computeLigne(l, atIdx) {
  const at   = atIdx ?? _nowIdx();
  const ref  = _ymIdx(l.refDate) ?? _nowIdx();
  const last = _ligneLastIdx(l);
  const r    = (parseFloat(l.rate) || 0) / 100 / 12;

  // Après la dernière échéance : soldé (prêt in fine : capital remboursé à la fin)
  const crd = at >= last ? 0 : (at <= ref ? (parseFloat(l.crd) || 0) : _simulateLigne(l, at).bal);
  const n   = Math.max(0, last - Math.max(at, ref));
  const active = n > 0 && crd > 0.5;
  const next   = active ? _palierFor(l, Math.max(at, ref) + 1) : null;
  const lm     = next ? (parseFloat(next.mensualite) || 0) : 0;

  // Intérêts restants à partir de `at`
  let interestRemaining = 0;
  if (active) {
    let bal = crd;
    for (let m = Math.max(at, ref) + 1; m <= last; m++) {
      const p = _palierFor(l, m);
      const i = bal * r;
      interestRemaining += i;
      bal = bal + i - (parseFloat(p.mensualite) || 0);
      if (bal <= 0.005) break;
    }
  }

  // Prochain changement de mensualité (palier suivant)
  let nextChange = null;
  if (active && next) {
    const after = _palierFor(l, _palierEnd(next) + 1);
    if (after) nextChange = { fromIdx: _palierEnd(next) + 1, mensualite: parseFloat(after.mensualite) || 0 };
  }

  return { crd, lm, n, active, interestRemaining, nextChange, lastIdx: last };
}

// Cohérence de la saisie : les paliers soldent-ils le prêt à la date de fin ?
// Écart → saisie à vérifier (ou prêt in fine, dont le capital part à la fin).
function ligneCoherence(l) {
  const last = _ligneLastIdx(l);
  if (!isFinite(last)) return null;
  const sim = _simulateLigne(l, last);
  const crdRef = parseFloat(l.crd) || 0;
  const tol = Math.max(100, crdRef * 0.01);
  if (sim.bal > tol) return { kind: 'reste', amount: sim.bal };
  if (sim.payoffIdx !== null && sim.payoffIdx < last - 1)
    return { kind: 'tot', idx: sim.payoffIdx };
  return null;
}

// ── Calcul consolidé d'un crédit ──────────────────────────────

function computeCredit(c, atIdx) {
  const insM   = parseFloat(c.insuranceMonthly) || 0;
  const lignes = c.lignes || [];
  const ls     = lignes.map(l => computeLigne(l, atIdx));

  const lm     = ls.reduce((s, l) => s + l.lm, 0);
  const crd    = ls.reduce((s, l) => s + l.crd, 0);
  const n      = ls.reduce((mx, l) => Math.max(mx, l.n), 0);
  const active = ls.some(l => l.active);
  const interestRemaining = ls.reduce((s, l) => s + l.interestRemaining, 0);
  const lastIdx = ls.reduce((mx, l) => Math.max(mx, l.lastIdx), -Infinity);

  // Progression : seulement si le montant d'origine est connu pour chaque ligne
  const known = lignes.length > 0 && lignes.every(l => parseFloat(l.initialAmount) > 0);
  const totalAmount = known ? lignes.reduce((s, l) => s + parseFloat(l.initialAmount), 0) : null;
  const pct = known ? Math.min(Math.max(1 - crd / totalAmount, 0), 1) : null;

  return {
    lm, totM: active ? lm + insM : 0, crd, n, active,
    interestRemaining,
    costRemaining: interestRemaining + insM * n,   // intérêts + assurance restants
    totalAmount, pct,
    paidCapital: known ? Math.max(totalAmount - crd, 0) : null,
    lastIdx, lignes: ls,
  };
}

// ── Migration vers le format 2 ─────────────────────────────────

function _migrateCredit(c) {
  if (c.format === 2) return c;
  const nowIdx = _nowIdx();

  // Format très ancien : amount/rate/duration à la racine
  if (!c.lignes && c.amount !== undefined) {
    c.lignes = [{ id: 'l_legacy', name: 'Prêt principal',
      amount: parseFloat(c.amount) || 0, rate: parseFloat(c.rate) || 0, duration: parseInt(c.duration) || 240 }];
  }

  let lignes;
  if (c.mode === 'simple') {
    lignes = [{
      id: _newLigneId(), name: 'Prêt principal',
      crd: parseFloat(c.simpleCrd) || 0,
      rate: parseFloat(c.simpleRate) || 0,
      refDate: c.simpleRefDate || _idxYm(nowIdx),
      initialAmount: null,
      paliers: [{ id: _newLigneId(), mensualite: parseFloat(c.simpleLm) || 0, endDate: c.simpleEndDate || '' }],
    }];
  } else {
    // Ancien mode avancé : montant d'origine + date de 1er paiement (+ paliers en durée)
    lignes = (c.lignes || []).map(l => _migrateAmountLigne(l, c.startDate, nowIdx));
  }

  const out = {
    id: c.id, name: c.name, format: 2,
    type: c.type, subtype: c.subtype ?? null,
    insuranceMonthly: parseFloat(c.insuranceMonthly) || 0,
    loyerPercu: parseFloat(c.loyerPercu) || 0,
    lignes,
  };
  return out;
}

function _migrateAmountLigne(l, globalStart, nowIdx) {
  const P = parseFloat(l.amount) || 0;
  const r = (parseFloat(l.rate) || 0) / 100 / 12;
  let old = (l.paliers || [])
    .map(p => ({ duration: parseInt(p.duration) || 0, mensualite: parseFloat(p.mensualite) || 0 }))
    .filter(p => p.duration > 0);
  if (!old.length) {
    const n  = parseInt(l.duration) || 0;
    const lm = r > 0 ? P * r / (1 - Math.pow(1 + r, -n)) : (n > 0 ? P / n : 0);
    old = [{ duration: n, mensualite: Math.round(lm * 100) / 100 }];
  }
  const n = old.reduce((s, p) => s + p.duration, 0);

  // 1re échéance : date de la ligne, sinon date du crédit, sinon le mois prochain
  // (l'ancien calcul considérait alors le prêt comme non commencé)
  const startIdx = l.startDate ? _ymIdx(l.startDate.slice(0, 7))
    : (globalStart ? _ymIdx(globalStart) : nowIdx + 1);
  const k = Math.min(Math.max(nowIdx - startIdx + 1, 0), n);   // échéances payées

  let bal = P, paid = 0;
  for (const p of old) {
    const months = Math.min(k - paid, p.duration);
    for (let i = 0; i < months; i++) bal = Math.max(bal * (1 + r) - p.mensualite, 0);
    paid += months;
    if (paid >= k) break;
  }

  let cum = 0;
  const paliers = old.map(p => {
    cum += p.duration;
    return { id: _newLigneId(), mensualite: p.mensualite, endDate: _idxYm(startIdx + cum - 1) };
  });

  return {
    id: l.id || _newLigneId(), name: l.name || 'Prêt principal',
    crd: Math.round(bal * 100) / 100,
    rate: parseFloat(l.rate) || 0,
    refDate: _idxYm(startIdx + k - 1),
    initialAmount: P || null,
    paliers,
  };
}

// ── CRUD ───────────────────────────────────────────────────────

let _pendingDeleteCreditId = null;

function deleteCredit(id) {
  const c = _credits.find(x => x.id === id);
  if (!c) return;
  _pendingDeleteCreditId = id;
  const el = G('deleteCreditModalName');
  if (el) el.textContent = '« ' + c.name + ' » sera définitivement supprimé.';
  G('deleteCreditModal').style.display = 'flex';
}

function closeDeleteCreditModal() {
  G('deleteCreditModal').style.display = 'none';
  _pendingDeleteCreditId = null;
}

function confirmDeleteCreditAction() {
  const id = _pendingDeleteCreditId;
  closeDeleteCreditModal();
  if (!id) return;
  _credits = _credits.filter(c => c.id !== id);
  saveCredits();
  renderCreditList();
  if (typeof refresh === 'function') refresh();
  if (typeof refreshHome === 'function') refreshHome();
}

// ── Formulaire crédit — lignes et paliers ──────────────────────

let _editingCreditId = null;
let _creditLignes    = [];

function _newLigneId() { return 'l_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6); }

function _emptyLigne() {
  return { id: _newLigneId(), name: '', crd: '', rate: '', initialAmount: '',
           paliers: [{ id: _newLigneId(), mensualite: '', endDate: '' }] };
}

function addLigne() {
  _creditLignes.push(_emptyLigne());
  _renderLignes();
}

function removeLigne(id) {
  if (_creditLignes.length <= 1) return;
  _creditLignes = _creditLignes.filter(l => l.id !== id);
  _renderLignes();
}

function updateLigneField(id, field, value) {
  const l = _creditLignes.find(l => l.id === id);
  if (l) l[field] = value;
}

function addPalier(ligneId) {
  const l = _creditLignes.find(l => l.id === ligneId);
  if (!l) return;
  l.paliers.push({ id: _newLigneId(), mensualite: '', endDate: '' });
  _renderLignes();
}

function removePalier(ligneId, palierId) {
  const l = _creditLignes.find(l => l.id === ligneId);
  if (!l || l.paliers.length <= 1) return;
  l.paliers = l.paliers.filter(p => p.id !== palierId);
  _renderLignes();
}

function updatePalierField(ligneId, palierId, field, value) {
  const l = _creditLignes.find(l => l.id === ligneId);
  const p = l && l.paliers.find(p => p.id === palierId);
  if (p) p[field] = value;
}

function _renderLignes() {
  const container = G('cfLignes');
  if (!container) return;

  const isImmo = G('cfType').value === 'immo';
  const LABELS = {
    principale: ['Prêt principal', 'PTZ', 'Prêt employeur', 'PAS'],
    locatif:    ['Prêt principal', 'Prêt relais', 'Prêt in fine'],
    conso:      ['Prêt consommation'],
  };
  const subtype  = isImmo ? (G('cfSubtype').value || 'principale') : 'conso';
  const defaults = LABELS[subtype] || [];
  const multi    = _creditLignes.length > 1;

  container.innerHTML = _creditLignes.map((l, i) => {
    const placeholder = defaults[i] || ('Ligne ' + (i + 1));
    const several = l.paliers.length > 1;
    return `<div class="ligne-card">
      ${multi || isImmo ? `<div class="ligne-head">
        <span class="ligne-num">Ligne ${i + 1}</span>
        ${multi ? `<button class="comp-remove-btn" onclick="removeLigne('${l.id}')" title="Supprimer">&#10005;</button>` : ''}
      </div>
      <div class="field" style="margin-bottom:8px;">
        <label style="font-size:.82rem;">Nom</label>
        <input type="text" value="${escHtml(l.name || '')}" placeholder="${placeholder}"
          oninput="updateLigneField('${l.id}','name',this.value)" style="min-height:38px;">
      </div>` : ''}
      <div class="comp-fields ligne-fields">
        <div class="field">
          <label style="font-size:.82rem;">Capital restant d&#251; aujourd'hui (&#8364;)</label>
          <input type="number" value="${l.crd ?? ''}" min="0" step="100" inputmode="decimal" placeholder="211 000"
            oninput="updateLigneField('${l.id}','crd',this.value)">
        </div>
        <div class="field">
          <label style="font-size:.82rem;">Taux nominal (%)</label>
          <input type="number" value="${l.rate ?? ''}" min="0" step="0.01" inputmode="decimal" placeholder="1.30"
            oninput="updateLigneField('${l.id}','rate',this.value)">
        </div>
        <div class="field" style="grid-column:1/-1;">
          <label style="font-size:.82rem;">Montant emprunt&#233; &#224; l'origine (&#8364;) <span class="paliers-hint" style="color:var(--muted);">&mdash; facultatif, pour suivre la progression</span></label>
          <input type="number" value="${l.initialAmount || ''}" min="0" step="1000" inputmode="decimal" placeholder="250 000"
            oninput="updateLigneField('${l.id}','initialAmount',this.value)">
        </div>
      </div>

      <div class="paliers-wrap">
        <div class="paliers-header">
          <span class="paliers-label">${several ? 'Paliers de mensualit&#233;s' : 'Mensualit&#233;'} <span class="paliers-hint">(hors assurance)</span></span>
          <button class="btn-palier" onclick="addPalier('${l.id}')">+ Palier</button>
        </div>
        ${l.paliers.map((p, pi) => `
          <div class="palier-row">
            ${several ? `<span class="palier-num">Palier ${pi + 1}</span>` : ''}
            <div class="field" style="flex:1;gap:3px;">
              <label style="font-size:.72rem;">Mensualit&#233; (&#8364;)</label>
              <input type="number" value="${p.mensualite ?? ''}" min="0" step="10" placeholder="869" style="min-height:36px;"
                oninput="updatePalierField('${l.id}','${p.id}','mensualite',this.value)">
            </div>
            <div class="field" style="flex:1;gap:3px;">
              <label style="font-size:.72rem;">${several && pi < l.paliers.length - 1 ? 'Jusqu\'&#224;' : 'Derni&#232;re &#233;ch&#233;ance'}</label>
              <input type="month" value="${p.endDate || ''}" style="min-height:36px;"
                onchange="updatePalierField('${l.id}','${p.id}','endDate',this.value)">
            </div>
            ${several ? `<button class="comp-remove-btn" onclick="removePalier('${l.id}','${p.id}')" style="margin-bottom:2px;">&#10005;</button>` : ''}
          </div>`).join('')}
        <div class="paliers-empty">${several
          ? 'Saisissez uniquement les paliers &#224; venir, dans l\'ordre. Diff&#233;r&#233; total&nbsp;: mensualit&#233; 0&nbsp;&#8364;.'
          : 'Pr&#234;t &#224; paliers ou en diff&#233;r&#233;&nbsp;? Ajoutez un palier par p&#233;riode.'}</div>
      </div>
    </div>`;
  }).join('');

  // Bouton "Ajouter une ligne" — uniquement pour immo
  const addBtn = G('cfAddLigneBtn');
  if (addBtn) addBtn.style.display = isImmo ? '' : 'none';
}

// Ligne stockée → ligne du formulaire, ramenée à aujourd'hui :
// CRD actuel recalculé, paliers déjà terminés retirés.
function _ligneToForm(l) {
  const now = _nowIdx();
  const st  = computeLigne(l, now);
  let paliers = (l.paliers || []).filter(p => (_palierEnd(p) ?? Infinity) > now);
  if (!paliers.length && l.paliers?.length) paliers = [l.paliers[l.paliers.length - 1]];
  const ref = _ymIdx(l.refDate) ?? now;
  return {
    id: l.id, name: l.name || '',
    crd: Math.round(now > ref ? st.crd : (parseFloat(l.crd) || 0)),
    rate: l.rate ?? '',
    initialAmount: l.initialAmount || '',
    paliers: paliers.map(p => ({ id: p.id || _newLigneId(), mensualite: p.mensualite, endDate: p.endDate })),
  };
}

function openCreditForm(id) {
  _editingCreditId = id || null;
  const c = id ? _credits.find(x => x.id === id) : null;

  G('creditFormTitle').textContent = c ? 'Modifier le crédit' : 'Nouveau crédit';
  G('cfName').value        = c?.name             || '';
  G('cfType').value        = c?.type             || 'immo';
  G('cfSubtype').value     = c?.subtype          || 'principale';
  G('cfInsurance').value   = c?.insuranceMonthly || 0;
  G('cfLoyer').value       = c?.loyerPercu       || 0;
  G('cfError').textContent = '';

  _creditLignes = c?.lignes?.length ? c.lignes.map(_ligneToForm) : [_emptyLigne()];

  updateCreditFormSubtype();
  G('creditFormPopup').classList.add('open');
}

function closeCreditForm() {
  G('creditFormPopup').classList.remove('open');
  _editingCreditId = null;
}

function updateCreditFormSubtype() {
  const isImmo   = G('cfType').value === 'immo';
  const isLocatif = isImmo && G('cfSubtype').value === 'locatif';
  const row      = G('cfSubtypeRow');
  const loyerRow = G('cfLoyerRow');
  if (row)      row.style.display      = isImmo    ? '' : 'none';
  if (loyerRow) loyerRow.style.display = isLocatif ? '' : 'none';
  _renderLignes();
}

function _validateLignes() {
  const now = _nowIdx();
  for (let i = 0; i < _creditLignes.length; i++) {
    const l = _creditLignes[i];
    const tag = _creditLignes.length > 1 ? `Ligne ${i + 1} : ` : '';
    if (!(parseFloat(l.crd) > 0))                        return tag + 'capital restant dû requis.';
    if (l.rate === '' || !(parseFloat(l.rate) >= 0))    return tag + 'taux nominal requis (0 pour un PTZ).';
    let prev = now;
    for (let j = 0; j < l.paliers.length; j++) {
      const p = l.paliers[j];
      const ptag = tag + (l.paliers.length > 1 ? `palier ${j + 1} : ` : '');
      if (p.mensualite === '' || !(parseFloat(p.mensualite) >= 0)) return ptag + 'mensualité requise (0 pour un différé total).';
      const e = _ymIdx(p.endDate);
      if (e === null) return ptag + (j === l.paliers.length - 1 ? 'date de dernière échéance requise.' : 'date de fin requise.');
      if (e <= prev)  return ptag + (j === 0 ? 'la date doit être postérieure au mois en cours.' : 'les dates doivent se suivre dans l\'ordre.');
      prev = e;
    }
    if (!l.paliers.some(p => parseFloat(p.mensualite) > 0)) return tag + 'au moins une mensualité doit être supérieure à 0.';
  }
  return null;
}

function saveCreditForm() {
  const name = G('cfName').value.trim();
  if (!name) { G('cfError').textContent = 'Le nom est requis.'; return; }
  const err = _validateLignes();
  if (err) { G('cfError').textContent = err; return; }

  // Le CRD saisi vaut pour le mois en cours
  const refDate = _idxYm(_nowIdx());
  const isImmo  = G('cfType').value === 'immo';
  const lignes  = (isImmo ? _creditLignes : _creditLignes.slice(0, 1)).map((l, i) => ({
    id:            l.id,
    name:          l.name || (_creditLignes.length > 1 ? 'Ligne ' + (i + 1) : 'Prêt principal'),
    crd:           parseFloat(l.crd) || 0,
    rate:          parseFloat(l.rate) || 0,
    refDate,
    initialAmount: parseFloat(l.initialAmount) > 0 ? parseFloat(l.initialAmount) : null,
    paliers:       l.paliers.map(p => ({ id: p.id, mensualite: parseFloat(p.mensualite) || 0, endDate: p.endDate })),
  }));

  const credit = {
    id:               _editingCreditId || ('cred_' + Date.now()),
    name,
    format:           2,
    type:             G('cfType').value,
    subtype:          isImmo ? G('cfSubtype').value : null,
    insuranceMonthly: parseFloat(G('cfInsurance').value) || 0,
    loyerPercu:       parseFloat(G('cfLoyer').value)     || 0,
    lignes,
  };

  if (_editingCreditId) {
    const idx = _credits.findIndex(c => c.id === _editingCreditId);
    if (idx >= 0) _credits[idx] = credit;
  } else {
    _credits.push(credit);
  }

  saveCredits();
  closeCreditForm();
  renderCreditList();
  if (typeof refresh === 'function') refresh();
  if (typeof refreshHome === 'function') refreshHome();
  if (typeof _afterSaveCreditForBien === 'function') _afterSaveCreditForBien(credit.id);
}

// ── Rendu liste ────────────────────────────────────────────────

function renderCreditList() {
  const container = G('creditList');
  if (!container) return;

  if (_credits.length === 0) {
    container.innerHTML = '<div class="pli-empty">Aucun crédit enregistré.<br>Ajoutez votre premier crédit ci-dessous.</div>';
    _updateCreditSummary(0, 0);
    return;
  }

  let totalM = 0, totalCrd = 0;

  container.innerHTML = _credits.map(c => {
    const m = computeCredit(c);
    totalM   += m.totM;
    totalCrd += m.crd;

    const typeLabel = c.type === 'immo'
      ? (c.subtype === 'locatif' ? 'Immo locatif' : 'Immo résidence')
      : 'Consommation';
    const typeColor = c.type === 'immo'
      ? (c.subtype === 'locatif' ? '#7a5c9a' : 'var(--primary)')
      : 'var(--warn)';

    const lignes = c.lignes || [];
    const anyChange = m.lignes.some(l => l.nextChange);

    // Détail par ligne : plusieurs lignes, ou changement de palier à venir
    const lignesDetail = (lignes.length > 1 || anyChange)
      ? `<div class="credit-lignes-detail">
          ${lignes.map((l, i) => {
            const ll = m.lignes[i];
            const change = ll.nextChange
              ? ` · puis ${euro(ll.nextChange.mensualite)}/mois dès ${_idxFr(ll.nextChange.fromIdx)}` : '';
            return `<div class="credit-ligne-row">
              <span class="clr-name">${escHtml(l.name || 'Ligne')}</span>
              <span class="clr-info">${parseFloat(l.rate || 0).toFixed(2)}% · ${euro(ll.lm)}/mois${change}</span>
              <span class="clr-crd">${ll.active ? 'restant ' + euro(ll.crd) : '✓ soldé'}</span>
            </div>`;
          }).join('')}
        </div>`
      : '';

    // Saisie incohérente (paliers qui ne soldent pas le prêt à la date de fin)
    const warns = lignes.map(l => {
      const w = ligneCoherence(l);
      if (!w) return '';
      const who = lignes.length > 1 ? escHtml(l.name || 'Ligne') + ' : ' : '';
      return w.kind === 'reste'
        ? `${who}il resterait ${euro(w.amount)} à la dernière échéance. Vérifiez taux, mensualités et dates (normal pour un prêt in fine).`
        : `${who}le prêt serait soldé dès ${_idxFr(w.idx)}, avant la date de fin saisie. Vérifiez taux, mensualités et dates.`;
    }).filter(Boolean);

    const pctBar = m.pct !== null ? Math.round(m.pct * 100) : null;
    const endLabel = isFinite(m.lastIdx) ? _idxFr(m.lastIdx) : '—';

    return `<div class="credit-card">
      <div class="credit-card-head">
        <div>
          <div class="credit-name">${escHtml(c.name)}</div>
          <span class="credit-type-badge" style="color:${typeColor};border-color:${typeColor}55;background:${typeColor}12;">${typeLabel}</span>
          ${lignes.length > 1 ? `<span class="credit-type-badge" style="color:var(--muted);border-color:var(--border);background:var(--surface-2);margin-left:4px;">${lignes.length} lignes</span>` : ''}
        </div>
        <div class="credit-actions">
          <button class="pli-btn" onclick="openCreditForm('${c.id}')" title="Modifier">✏</button>
          <button class="pli-btn pli-delete" onclick="deleteCredit('${c.id}')" title="Supprimer">✕</button>
        </div>
      </div>
      ${lignesDetail}
      ${warns.map(w => `<div class="hint" style="color:var(--warn);margin:6px 0;">⚠ ${w}</div>`).join('')}
      ${c.subtype === 'locatif' && c.loyerPercu > 0 ? `
      <div class="credit-loyer-row">
        <span>Loyer perçu</span>
        <span style="color:var(--success);font-weight:700;">${euro(c.loyerPercu)}/mois</span>
        <span style="color:var(--muted);font-size:.75rem;">Effort mensuel net : ${euro(Math.max(m.totM - c.loyerPercu, 0))}/mois</span>
      </div>` : ''}
      ${pctBar !== null ? `
      <div class="credit-progress-wrap">
        <div class="credit-progress-bar" style="width:${pctBar}%"></div>
      </div>` : ''}
      <div class="credit-progress-label">${m.active
        ? `${m.n} mois restants · dernière échéance ${endLabel}${pctBar !== null ? ` · ${pctBar}% du capital remboursé` : ''}`
        : `✓ Soldé · dernière échéance ${endLabel}`
      }</div>
      <div class="credit-metrics">
        <div class="credit-metric">
          <div class="cm-label">Mensualité totale</div>
          <div class="cm-value">${euro(m.totM)}<span style="font-weight:400;font-size:.72rem;color:var(--muted);">/mois</span></div>
        </div>
        <div class="credit-metric">
          <div class="cm-label">Capital restant</div>
          <div class="cm-value">${euro(m.crd)}</div>
        </div>
        <div class="credit-metric">
          <div class="cm-label">Intérêts restants</div>
          <div class="cm-value cm-warn">${euro(m.interestRemaining)}</div>
        </div>
        <div class="credit-metric">
          <div class="cm-label">Coût restant (int. + assur.)</div>
          <div class="cm-value cm-warn">${euro(m.costRemaining)}</div>
        </div>
      </div>
    </div>`;
  }).join('');

  _updateCreditSummary(totalM, totalCrd);
}

function _updateCreditSummary(totalM, totalCrd) {
  const elM   = G('creditSumM');
  const elCrd = G('creditSumCrd');
  const elN   = G('creditSumN');
  if (elM)   elM.textContent   = euro(totalM) + '/mois';
  if (elCrd) elCrd.textContent = euro(totalCrd);
  if (elN)   elN.textContent   = _credits.length + ' crédit' + (_credits.length > 1 ? 's' : '');
}

// ── PDF Parser ─────────────────────────────────────────────────

if (typeof pdfjsLib !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

function openPdfParser() {
  G('pdfParserPopup').classList.add('open');
  G('pdfParserResult').style.display = 'none';
  G('pdfParserStatus').textContent = '';
  G('pdfFile').value = '';
}

function closePdfParser() {
  G('pdfParserPopup').classList.remove('open');
}

async function parsePdfFile() {
  const file = G('pdfFile').files[0];
  if (!file) return;
  const status = G('pdfParserStatus');

  try {
    if (typeof pdfjsLib === 'undefined') {
      status.textContent = '⚠ PDF.js non chargé. Vérifiez votre connexion internet.';
      return;
    }
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

    status.textContent = 'Lecture du PDF…';
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    status.textContent = `${pdf.numPages} page(s) détectée(s)… Analyse du tableau…`;

    let items = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page    = await pdf.getPage(p);
      const content = await page.getTextContent();
      const vp      = page.getViewport({ scale: 1 });
      const yOffset = (p - 1) * vp.height * 1.05;
      content.items.forEach(it => {
        if (!it.str.trim()) return;
        items.push({
          str: it.str.trim(),
          x:   Math.round(it.transform[4]),
          y:   Math.round(vp.height - it.transform[5] + yOffset),
        });
      });
    }

    const rows   = _groupByRow(items, 5);
    const parsed = _parseAmortTable(rows);

    if (!parsed) {
      status.textContent = '⚠ Tableau d\'amortissement non détecté. Assurez-vous que le PDF contient bien un tableau d\'amortissement texte (non scanné).';
      return;
    }

    status.textContent = '✓ Tableau détecté avec succès.';
    _showPdfResult(parsed);

  } catch(e) {
    status.textContent = '⚠ Erreur : ' + e.message;
  }
}

function _groupByRow(items, tol) {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  let curY = null, curRow = null;
  for (const it of sorted) {
    if (curY === null || Math.abs(it.y - curY) > tol) {
      curRow = []; rows.push(curRow); curY = it.y;
    }
    curRow.push(it);
  }
  return rows;
}

function _parseAmortTable(rows) {
  const COLS = {
    date:      ['date', 'période', 'periode'],
    crd:       ['capital restant', 'restant dû', 'restant du', 'solde', 'crd', 'capital dû', 'encours'],
    interest:  ['intérêts', 'interets', 'intérêt', 'interet', 'int.'],
    capital:   ['capital amorti', 'amortissement', 'part capital', 'remb. cap'],
    payment:   ['échéance', 'echeance', 'mensualité', 'mensualite', 'total échéance'],
    insurance: ['assurance', 'adi', 'prime'],
  };

  let headerIdx = -1, colX = {};
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const text = rows[i].map(t => t.str.toLowerCase()).join(' ');
    if (COLS.crd.some(k => text.includes(k)) && COLS.interest.some(k => text.includes(k))) {
      headerIdx = i;
      for (const [col, patterns] of Object.entries(COLS)) {
        for (const token of rows[i]) {
          if (patterns.some(p => token.str.toLowerCase().includes(p)) && !colX[col])
            colX[col] = token.x;
        }
      }
      break;
    }
  }
  if (headerIdx === -1 || !colX.crd) return null;

  const dataRows = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    if (rows[i].length < 3) continue;
    const cell = col => colX[col] === undefined ? null :
      rows[i].reduce((b, t) => Math.abs(t.x - colX[col]) < Math.abs((b?.x ?? 9999) - colX[col]) ? t : b, null)?.str ?? null;
    const rowObj = {};
    for (const col of Object.keys(COLS)) rowObj[col] = cell(col);
    if (Object.values(rowObj).some(v => v && /\d/.test(v))) dataRows.push(rowObj);
    const txt = rows[i].map(t => t.str.toLowerCase()).join(' ');
    if (dataRows.length > 3 && /^total\b/.test(txt)) break;
  }
  if (dataRows.length === 0) return null;

  const pn = str => {
    if (!str) return null;
    const n = parseFloat(str.replace(/[€\s]/g, '').replace(/\./g, '').replace(',', '.'));
    return isFinite(n) ? n : null;
  };
  const parseDate = str => {
    if (!str) return null;
    let m;
    if ((m = str.match(/(\d{1,2})\/(\d{4})/)))          return new Date(+m[2], +m[1]-1, 1);
    if ((m = str.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/)))return new Date(+m[3], +m[2]-1, 1);
    if ((m = str.match(/(\d{4})-(\d{2})/)))             return new Date(+m[1], +m[2]-1, 1);
    return null;
  };

  const first     = dataRows[0];
  const firstCrd  = pn(first.crd);
  const firstCap  = pn(first.capital);
  const amount    = firstCrd !== null && firstCap !== null ? firstCrd + firstCap : firstCrd;
  const payment   = pn(first.payment);
  const insurance = pn(first.insurance);

  const today = new Date();
  let currentIdx = dataRows.length - 1, hasDates = false;
  for (let i = 0; i < dataRows.length; i++) {
    const d = parseDate(dataRows[i].date);
    if (d) { hasDates = true; if (d <= today) currentIdx = i; }
  }

  const current    = dataRows[currentIdx];
  const crd        = pn(current.crd);
  const paidRows   = dataRows.slice(0, currentIdx + 1);
  const paidInt    = paidRows.reduce((s, r) => s + (pn(r.interest) || 0), 0);
  const paidTotal  = (currentIdx + 1) * ((payment || 0) + (insurance || 0));
  const totInt     = dataRows.reduce((s, r) => s + (pn(r.interest) || 0), 0);

  return {
    amount, payment, insurance, crd, paidTotal, paidInt,
    totalCost: totInt + (insurance || 0) * dataRows.length,
    duration: dataRows.length,
    currentRow: currentIdx + 1,
    totalRows: dataRows.length,
    hasDates,
  };
}

function _showPdfResult(data) {
  G('prAmount').textContent    = data.amount    ? euro(data.amount)    : '—';
  G('prPayment').textContent   = data.payment   ? euro(data.payment)  + '/mois' : '—';
  G('prInsurance').textContent = data.insurance ? euro(data.insurance)+ '/mois' : '—';
  G('prCrd').textContent       = data.crd       ? euro(data.crd)       : '—';
  G('prPaid').textContent      = data.paidTotal ? euro(data.paidTotal) : '—';
  G('prTotalCost').textContent = data.totalCost ? euro(data.totalCost) : '—';
  G('prDuration').textContent  = data.duration + ' mensualités';
  G('prCurrentRow').textContent= data.hasDates
    ? `Mensualité ${data.currentRow} / ${data.totalRows}`
    : `Dernière mensualité (${data.totalRows})`;
  G('pdfParserResult').style.display = 'block';
  window._parsedCredit = data;
}

function importParsedCredit() {
  const data = window._parsedCredit;
  if (!data) return;
  closePdfParser();
  openCreditForm(null);

  // Pré-remplir la première ligne avec les données parsées
  if (_creditLignes.length > 0) {
    const l = _creditLignes[0];
    l.name = 'Prêt principal';
    if (data.crd)     l.crd           = Math.round(data.crd);
    if (data.amount)  l.initialAmount = Math.round(data.amount);
    const remaining = data.hasDates ? data.totalRows - data.currentRow : 0;
    l.paliers = [{ id: _newLigneId(), mensualite: data.payment ? Math.round(data.payment * 100) / 100 : '',
                   endDate: remaining > 0 ? _idxYm(_nowIdx() + remaining) : '' }];

    // Retrouver le taux par bisection (borne haute 20 % : l'ancienne borne à 3 %
    // plafonnait à tort les prêts récents)
    if (data.payment && data.amount && data.duration) {
      const P = data.amount, m = data.payment, n = data.duration;
      let lo = 0.00001, hi = 20;
      for (let i = 0; i < 120; i++) {
        const mid = (lo + hi) / 2;
        const r   = mid / 100 / 12;
        const calc = r > 0 ? P * r / (1 - Math.pow(1+r, -n)) : P / n;
        calc > m ? hi = mid : lo = mid;
      }
      l.rate = ((lo + hi) / 2).toFixed(2);
    }
    if (data.insurance) G('cfInsurance').value = data.insurance.toFixed(2);
    _renderLignes();
  }
}

// ── Init ───────────────────────────────────────────────────────

function initCredits() {
  loadCredits();
  renderCreditList();
  // main.js a déjà calculé avant le chargement des crédits → recalcul
  if (typeof refresh === 'function') refresh();
}

initCredits();

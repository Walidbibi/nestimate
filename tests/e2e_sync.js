// Test de bout en bout du compte et de la synchro (V2) : 2-3 appareils simulés, 20 vérifications.
// Prérequis : app servie sur localhost:3000, Playwright, et confirmation email DÉSACTIVÉE
// le temps du test (Supabase > Authentication > Sign In / Providers), à réactiver après.
// Les comptes de test sont supprimés en fin de test.
const { chromium } = require('playwright');
const fs = require('fs');
// Librairie servie en local (npm pack @supabase/supabase-js@2.120.0) : SUPABASE_UMD=chemin/vers/supabase.js
const LIB = fs.readFileSync(process.env.SUPABASE_UMD);
const URL = 'http://localhost:3000/';
const T = Date.now();
const A = { email: `nestimate-test-a-${T}@example.com`, pw: 'test-password-123A' };
const B = { email: `nestimate-test-b-${T}@example.com`, pw: 'test-password-123B' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ok = 0, ko = 0;
const check = (name, cond, extra) => { cond ? ok++ : ko++; console.log((cond ? '✅ ' : '❌ ') + name + (!cond && extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); };

async function device(browser) {
  const page = await (await browser.newContext()).newPage();
  page.errs = []; page.on('pageerror', e => page.errs.push(e.message));
  page.reqs = [];
  await page.route('**/supabase-js@*/**', r => r.fulfill({ body: LIB, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } }));
  page.on('request', r => { if (r.url().includes('supabase.co')) page.reqs.push(r.method() + ' ' + r.url().replace(/\?.*/, '')); });
  return page;
}
const status = p => p.evaluate(() => G('accountBtn').dataset.status);
const ls = p => p.evaluate(() => ({ biens: JSON.parse(localStorage.getItem('nestimate_biens') || 'null'), profiles: JSON.parse(localStorage.getItem('nestimate_profiles') || 'null') }));
const names = l => (l.biens || []).map(b => b.name);
async function login(p, who) {
  await p.click('#accountBtn');
  await p.fill('#authEmail', who.email); await p.fill('#authPassword', who.pw);
  await p.click('#authSubmit');
}
async function addBien(p, name) {
  await p.evaluate(n => { _biens.push({ id: 'b_' + n, name: n, price: 100000, currentValue: null, creditId: null }); saveBiens(); renderBienList(); }, name);
}
const posts = p => p.reqs.filter(r => r.startsWith('POST') && r.includes('/rest/v1/user_data')).length;

(async () => {
  const browser = await chromium.launch();
  const d1 = await device(browser);
  await d1.goto(URL);
  await d1.evaluate(() => { localStorage.clear(); localStorage.setItem('nestimate_profiles', JSON.stringify({ current: 'Moi', list: { Moi: { salary1: '4100' } } })); });
  await d1.reload(); await sleep(800);
  await addBien(d1, 'Anon'); await sleep(2500);
  check('1. Anonyme : aucune donnée envoyée', !d1.reqs.some(r => r.includes('/rest/')), d1.reqs);

  await d1.click('#accountBtn'); await d1.click('text=Créer un compte');
  await d1.fill('#authEmail', A.email); await d1.fill('#authPassword', A.pw); await d1.click('#authSubmit');
  await d1.waitForSelector('text=Enregistrer dans mon compte', { timeout: 15000 });
  check('2. 1re connexion : résumé des données locales', (await d1.textContent('#authBody')).includes('1 profil, 0 crédit, 1 bien'), await d1.textContent('#authBody'));
  await d1.click('text=Enregistrer dans mon compte'); await sleep(2500);
  check('2. Import dans le compte : synchronisé', await status(d1) === 'ok', await status(d1));

  await addBien(d1, 'Maison'); await sleep(4000);
  check('3. Modification envoyée automatiquement', await status(d1) === 'ok' && posts(d1) >= 2, { s: await status(d1), posts: posts(d1) });

  const d2 = await device(browser);
  await d2.goto(URL); await sleep(500);
  await login(d2, A); await sleep(4000);
  const l2 = await ls(d2);
  check('4. Autre appareil : biens et profil retrouvés', names(l2).join() === 'Anon,Maison' && l2.profiles?.list?.Moi?.salary1 === '4100', { biens: names(l2), p: l2.profiles });
  check('4. Autre appareil : synchronisé', await status(d2) === 'ok', await status(d2));

  await addBien(d2, 'Studio'); await sleep(4000);
  await d1.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(4000);
  check("5. L'appareil 1 reçoit la modif de l'appareil 2", names(await ls(d1)).includes('Studio'), names(await ls(d1)));

  const p1 = posts(d1), p2 = posts(d2); await sleep(6000);
  check('6. Pas d\'envois en boucle', posts(d1) === p1 && posts(d2) === p2, { d1: [p1, posts(d1)], d2: [p2, posts(d2)] });

  await d2.route('**/rest/v1/**', r => r.abort());
  await d2.reload(); await sleep(1000);
  check('7. Compte en cours de chargement : « Synchronisation… »', await status(d2) === 'pending', await status(d2));
  await sleep(5000);
  check('7. Compte injoignable : bandeau affiché', await d2.evaluate(() => G('syncBanner').style.display !== 'none'));
  const before7 = posts(d2);
  await addBien(d2, 'NePasEnvoyer'); await sleep(3500);
  check('7. Compte injoignable : rien n\'est envoyé', posts(d2) === before7);
  await d2.unroute('**/rest/v1/**');
  await sleep(1000);
  await d2.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(5000);
  check('7. Retour du réseau : bandeau retiré, synchronisé', await status(d2) === 'ok' && await d2.evaluate(() => G('syncBanner').style.display === 'none'), await status(d2));

  await d1.click('#accountBtn'); await d1.click('text=Se déconnecter'); await sleep(2500);
  const l1b = await ls(d1);
  check('8. Déconnexion : données effacées de l\'appareil', !l1b.biens && !(l1b.profiles && Object.keys(l1b.profiles.list || {}).length), l1b);
  check('8. Déconnexion : bouton « Se connecter »', await status(d1) === 'anon');

  await d1.click('#accountBtn'); await d1.click('text=Créer un compte');
  await d1.fill('#authEmail', B.email); await d1.fill('#authPassword', B.pw); await d1.click('#authSubmit'); await sleep(3500);
  const rowsB = await d1.evaluate(async () => (await _sy_sb.from('user_data').select('user_id,biens')).data);
  check('9. B ne voit que sa ligne (pas celle de A)', rowsB.length === 1 && !(JSON.stringify(rowsB).includes('Maison')), rowsB);
  const upd = await d1.evaluate(async () => (await _sy_sb.from('user_data').update({ biens: ['hack'] }).neq('user_id', '00000000-0000-0000-0000-000000000000').select('user_id')).data);
  check('9. B ne peut modifier que sa ligne', upd.length === 1, upd);

  const d3 = await device(browser);
  await d3.goto(URL);
  await d3.evaluate(() => localStorage.setItem('nestimate_biens', JSON.stringify([{ id: 'x', name: 'Local', price: 1 }])));
  await d3.reload(); await sleep(500);
  await login(d3, A);
  await d3.waitForSelector('text=Quelles données garder', { timeout: 15000 });
  await d3.click('text=Garder les données du compte'); await sleep(4000);
  const l3 = await ls(d3);
  check('10. Conflit à la connexion : données du compte gardées', !names(l3).includes('Local') && names(l3).includes('Studio'), names(l3));
  check('10. Modif hors connexion envoyée au retour du réseau (compte inchangé ailleurs)', names(l3).includes('NePasEnvoyer'), names(l3));

  await d3.click('#accountBtn'); await d3.click('text=Supprimer mon compte'); await d3.click('#authDeleteBtn'); await sleep(3000);
  check('11. Suppression : données locales effacées', !(await ls(d3)).biens);

  await d2.reload(); await sleep(4000);
  check('12. Compte supprimé ailleurs : appareil 2 vidé au démarrage', !(await ls(d2)).biens, names(await ls(d2)));

  await d1.evaluate(async () => { await _sy_sb.rpc('delete_my_account'); });
  for (const p of [d1, d2, d3]) if (p.errs.length) console.log('Erreurs JS :', p.errs);
  console.log(`\n${ok} OK, ${ko} KO`);
  await browser.close();
})().catch(e => { console.error('ERREUR', e.message); process.exit(1); });

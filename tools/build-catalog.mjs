/* =====================================================================
   Construit un catalogue LÉGER à partir d'Atelier Stock (Firestore) :
   - catalog.json : seulement les pièces en stock (nom, prix, couleur…)
   - img/*.webp   : photos compressées (miniature + grande), nommées par
                    empreinte → une photo inchangée n'est jamais refaite.
   La page charge ce petit fichier au lieu de toute la base (photos en
   pleine taille incluses), donc elle s'affiche beaucoup plus vite.
   Lancé toutes les 5 min par .github/workflows/build-catalog.yml

   Lectures Firebase (limite gratuite : 50 000 par jour) :
   - à chaque passage : 4 petits documents ; si le stock, les packs, les catégories et les réglages n'ont pas bougé, on s'arrête là ;
   - relecture des produits si quelque chose a changé, et au moins toutes les 30 min (photo remplacée) ;
   - une photo déjà compressée n'est jamais relue (mémoire .state/state.json, gardée entre les passages par GitHub).
   ===================================================================== */
import { appendFileSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const PROJECT = 'aa-inventaire';
const KEY = 'AIzaSyAfMIEi1MynF82Jp1j1J1BFQM5w8182JTo';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const IMG_DIR = 'img', STATE_DIR = '.state', STATE = STATE_DIR + '/state.json', FULL_MS = 28 * 60000;

function val(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('mapValue' in v) return fields(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  return null;
}
function fields(f) { const o = {}; for (const k in f) o[k] = val(f[k]); return o; }

async function getDoc(path) {
  const r = await fetch(`${BASE}/${path}?key=${KEY}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Firestore ${path}: ${r.status}`);
  return fields((await r.json()).fields || {});
}
async function getProducts() {
  const out = []; let tok = '';
  do {
    const r = await fetch(`${BASE}/products?pageSize=50&key=${KEY}` + (tok ? `&pageToken=${encodeURIComponent(tok)}` : ''));
    if (!r.ok) throw new Error('Firestore products: ' + r.status);
    const j = await r.json();
    (j.documents || []).forEach(d => out.push(fields(d.fields || {})));
    tok = j.nextPageToken || '';
  } while (tok);
  return out;
}

// photo complète : le produit ne garde qu'une miniature, la vraie photo est dans photos/{imgId}
function fnv(s){ s = String(s || ''); let h = 2166136261; for(let i=0;i<s.length;i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h>>>0).toString(36) + s.length.toString(36); }
let seen = {}, photos = {}, lost = 0, nRead = 0;   // seen : imgId → empreinte de la photo (passages d'avant), photos : ce passage
async function fullOf(o){
  if(o && o.imgId && o.img && o.imgTh && fnv(o.img) === o.imgTh){
    try{ nRead++; const d = await getDoc('photos/' + o.imgId); if(d && d.d) return d.d; }catch(e){ lost++; }
  }
  return o ? o.img : '';
}

const used = new Set();
// photo d'une pièce : déjà compressée → fichiers réutilisés sans rien relire
async function photoOf(o, sizes) {
  const h = o && o.imgId && o.img && o.imgTh && fnv(o.img) === o.imgTh ? seen[o.imgId] : '';
  if (h) {
    const out = {}; for (const [tag] of sizes) out[tag] = `${IMG_DIR}/${h}-${tag}.${tag === 'q' ? 'jpg' : 'webp'}`;
    if (Object.values(out).every(f => existsSync(f))) { Object.values(out).forEach(f => used.add(f)); photos[o.imgId] = h; return out; }
  }
  const full = await fullOf(o), im = await images(full, sizes);
  if (im && o.imgId && full !== o.img) photos[o.imgId] = im.t.slice(IMG_DIR.length + 1).split('-')[0];
  return im;
}
async function images(dataUrl, sizes) {
  const m = String(dataUrl || '').match(/^data:image\/[a-z+]+;base64,(.*)$/s);
  if (!m) return null;
  const h = createHash('sha1').update(m[1]).digest('hex').slice(0, 14);
  const buf = Buffer.from(m[1], 'base64');
  const out = {};
  for (const [tag, w, q] of sizes) {
    const jpg = tag === 'q';   // q = JPEG carré pour le chatbot Messenger (photo entière, fond blanc)
    const file = `${IMG_DIR}/${h}-${tag}.${jpg ? 'jpg' : 'webp'}`;
    used.add(file);
    if (!existsSync(file)) {
      const img = jpg
        ? sharp(buf).rotate().resize({ width: w, height: w, fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' })
        : sharp(buf).rotate().resize({ width: w, withoutEnlargement: true });
      await (jpg ? img.jpeg({ quality: q, mozjpeg: true }) : img.webp({ quality: q })).toFile(file);
    }
    out[tag] = file;
  }
  return out;
}

// collage 4:5 (comme les vignettes) : modèles répartis en rangées, ex. 5 → 2 en haut + 3 en bas
async function packCollage(files) {
  files = files.filter(f => f && existsSync(f));
  if (!files.length) return null;
  const h = createHash('sha1').update('collage-v1|' + files.join('|')).digest('hex').slice(0, 14);
  const W = 1200, H = 1500, GAP = 8, n = files.length;
  const rows = n <= 2 ? 1 : n <= 6 ? 2 : 3, per = [];
  for (let r = 0, left = n; r < rows; r++) { const k = Math.floor(left / (rows - r)); per.push(k); left -= k; }
  const out = {}, big = `${IMG_DIR}/${h}-h.webp`;
  if (!existsSync(big)) {
    const tiles = []; let idx = 0;
    const rh = Math.floor((H - GAP * (rows + 1)) / rows);
    for (let r = 0; r < rows; r++) {
      const cw = Math.floor((W - GAP * (per[r] + 1)) / per[r]);
      for (let c = 0; c < per[r]; c++, idx++) {
        const input = await sharp(files[idx]).resize({ width: cw, height: rh, fit: 'cover', position: 'attention' }).toBuffer();
        tiles.push({ input, left: GAP + c * (cw + GAP), top: GAP + r * (rh + GAP) });
      }
    }
    await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } }).composite(tiles).webp({ quality: 88 }).toFile(big);
  }
  used.add(big); out.f = big;
  for (const [tag, w, q] of [['s', 96, 60], ['t', 480, 72]]) {
    const file = `${IMG_DIR}/${h}-${tag}.webp`; used.add(file);
    if (!existsSync(file)) await sharp(big).resize({ width: w }).webp({ quality: q }).toFile(file);
    out[tag] = file;
  }
  const q = `${IMG_DIR}/${h}-q.jpg`; used.add(q);
  if (!existsSync(q)) await sharp(big).resize({ width: 800, height: 800, fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 82, mozjpeg: true }).toFile(q);
  out.q = q;
  return out;
}

async function main() {
  mkdirSync(IMG_DIR, { recursive: true });
  const [light, cats, settings, packsDoc] = await Promise.all([getDoc('meta/stockLight'), getDoc('meta/categories'), getDoc('meta/settings'), getDoc('meta/packs')]);
  const key = createHash('sha1').update(JSON.stringify([light && light.data, cats, settings && settings.logoUrl, packsDoc])).digest('hex');
  let st = {}; try { st = JSON.parse(readFileSync(STATE, 'utf8')); } catch (e) {}
  if (light && light.data && st.key === key && Date.now() - st.at < FULL_MS && existsSync('catalog.json')) { console.log('Rien de nouveau (4 lectures)'); return; }
  seen = st.photos || {};
  const products = await getProducts();
  if (!products.length) throw new Error('Aucun produit lu — catalogue non modifié par sécurité');

  const models = [];
  for (const p of products.sort((a, b) => (a.order || 0) - (b.order || 0))) {
    if (!p || !p.id) continue;
    const raw = [{ src: p, qty: p.qty, price: p.price, code: p.code, color: p.colorName || '' }];
    (p.colors || []).forEach((c, i) => {
      if (!c) return;
      raw.push({ src: c, qty: c.qty, price: (c.price != null && c.price !== '') ? c.price : p.price,
        code: c.code || `${p.id}-${i + 1}`, color: c.name || '' });
    });
    const pieces = [];
    for (const pc of raw) {
      if (!pc.src || !pc.src.img || (Number(pc.qty) || 0) <= 0) continue;
      // s = pastille couleur (minuscule), t = vignette de la grille, h = photo HD ouverte par la cliente
      const sizes = [['s', 96, 60], ['t', 480, 70], ['h', 1200, 90]];
      sizes.push(['q', 800, 82]);   // photo carrée (entière, fond blanc) de chaque couleur pour le chatbot
      const im = await photoOf(pc.src, sizes);
      if (!im) continue;
      pieces.push({ s: im.s, t: im.t, f: im.h, ...(im.q ? { q: im.q } : {}), color: pc.color || `لون ${pieces.length + 1}`,
        price: Number(pc.price) || 0, qty: Number(pc.qty) || 0, code: String(pc.code || '') });
    }
    if (!pieces.length) continue;
    const bundle = (p.bundle && p.bundle.n >= 2 && p.bundle.price > 0) ? { n: p.bundle.n, p: p.bundle.price } : null;
    models.push({ id: p.id, cat: p.cat || '', order: p.order || 0, name: p.name || '', pieces, bundle });
  }

  let logo = '';
  if (settings && settings.logoUrl) {
    const im = await images(settings.logoUrl, [['logo', 300, 85]]);
    if (im) logo = im.logo;
  }

  // 📦 packs : des MODÈLES (la cliente choisit les couleurs) ; affiché si chaque modèle a au moins une couleur en stock
  const packs = [];
  for (const pk of ((packsDoc && Array.isArray(packsDoc.list)) ? packsDoc.list : [])) {
    if (!pk || !pk.id || !(Number(pk.price) > 0)) continue;
    const ids = [...new Set((pk.items || []).map(it => it && it.productId).filter(Boolean))];
    if (ids.length < 1 || !ids.every(id => models.some(m => m.id === id))) continue;
    // photo du pack = collage automatique des modèles (1re couleur en stock de chacun)
    let img = await packCollage(ids.map(id => models.find(m => m.id === id).pieces[0].f));
    if (!img && pk.img) {
      const im = await photoOf(pk, [['s', 96, 60], ['t', 480, 70], ['h', 1200, 90], ['q', 800, 82]]);
      if (im) img = { s: im.s, t: im.t, f: im.h, q: im.q };
    }
    packs.push({ id: pk.id, name: pk.name || '', price: Number(pk.price) || 0, order: pk.order || 0, img, models: ids });
  }

  const catalog = { cats: (cats && Array.isArray(cats.list)) ? cats.list : [], logo, models, packs };
  const json = JSON.stringify(catalog);
  const prev = existsSync('catalog.json') ? readFileSync('catalog.json', 'utf8') : '';
  if (json !== prev) writeFileSync('catalog.json', json);

  // supprime les photos qui ne servent plus (pièce vendue, photo changée)
  for (const f of readdirSync(IMG_DIR)) {
    const path = `${IMG_DIR}/${f}`;
    if ((f.endsWith('.webp') || f.endsWith('.jpg')) && !used.has(path)) unlinkSync(path);
  }
  console.log(`${models.length} modèles, ${packs.length} packs, ${models.reduce((t, m) => t + m.pieces.length, 0)} pièces en stock, ${json === prev ? 'aucun changement' : 'catalogue mis à jour'}, ${products.length + nRead + 4} lectures`);
  // une photo n'a pas pu être lue : pas de mémoire de ce passage, on recommence dans 5 min
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify({ key: lost ? '' : key, at: Date.now(), photos }));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'built=1\n');
}

main().catch(e => {
  console.error(e.message);
  if (/429/.test(e.message)) { console.log('Limite Firebase du jour atteinte : catalogue laissé tel quel, nouvel essai au prochain passage'); return; }
  process.exit(1);
});
// rafraîchissement manuel du catalogue
// rafraîchissement
// vérification après migration des photos

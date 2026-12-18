/* =====================================================================
   Construit un catalogue LÉGER à partir d'Atelier Stock (Firestore) :
   - catalog.json : seulement les pièces en stock (nom, prix, couleur…)
   - img/*.webp   : photos compressées (miniature + grande), nommées par
                    empreinte → une photo inchangée n'est jamais refaite.
   La page charge ce petit fichier au lieu de toute la base (photos en
   pleine taille incluses), donc elle s'affiche beaucoup plus vite.
   Lancé toutes les 5 min par .github/workflows/build-catalog.yml
   ===================================================================== */
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const PROJECT = 'aa-inventaire';
const KEY = 'AIzaSyAfMIEi1MynF82Jp1j1J1BFQM5w8182JTo';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const IMG_DIR = 'img';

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
async function fullOf(o){
  if(o && o.imgId && o.img && o.imgTh && fnv(o.img) === o.imgTh){
    try{ const d = await getDoc('photos/' + o.imgId); if(d && d.d) return d.d; }catch(e){}
  }
  return o ? o.img : '';
}

const used = new Set();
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

async function main() {
  mkdirSync(IMG_DIR, { recursive: true });
  const [products, cats, settings, packsDoc] = await Promise.all([getProducts(), getDoc('meta/categories'), getDoc('meta/settings'), getDoc('meta/packs').catch(() => null)]);
  if (!products.length) throw new Error('Aucun produit lu — catalogue non modifié par sécurité');

  const models = [];
  const byKey = {};   // clé de pièce (code) → photos déjà faites, pour les packs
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
      const im = await images(await fullOf(pc.src), sizes);
      if (!im) continue;
      pieces.push({ s: im.s, t: im.t, f: im.h, ...(im.q ? { q: im.q } : {}), color: pc.color || `لون ${pieces.length + 1}`,
        price: Number(pc.price) || 0, qty: Number(pc.qty) || 0, code: String(pc.code || '') });
      byKey[String(pc.code || `${p.id}-0`)] = { piece: pieces[pieces.length - 1], name: p.name || '' };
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

  // 📦 packs : affichés seulement si TOUTES leurs pièces sont en stock
  const packs = [];
  for (const pk of ((packsDoc && Array.isArray(packsDoc.list)) ? packsDoc.list : [])) {
    if (!pk || !pk.id || !(Number(pk.price) > 0)) continue;
    const parts = []; let ok = true; const need = {};
    for (const it of (pk.items || [])) {
      const p = products.find(x => x && x.id === it.productId);
      if (!p) { ok = false; break; }
      let ci = (it.colorIndex === undefined || it.colorIndex === null) ? null : Number(it.colorIndex);
      if (it.code) {
        if (String(p.code || '') === String(it.code)) ci = null;
        else { const k = (p.colors || []).findIndex(c => c && String(c.code || '') === String(it.code)); if (k >= 0) ci = k; }
      }
      const c = ci !== null ? (p.colors || [])[ci] : null;
      if (ci !== null && !c) { ok = false; break; }
      const key = c ? String(c.code || `${p.id}-${ci + 1}`) : String(p.code || `${p.id}-0`);
      const q = Math.max(1, parseInt(it.qty, 10) || 1);
      need[key] = (need[key] || 0) + q;
      const stock = Number(c ? c.qty : p.qty) || 0;
      const known = byKey[key];
      if (!known || stock < need[key]) { ok = false; break; }
      parts.push({ k: key, q, name: p.name || '', color: (c ? c.name : p.colorName) || '', s: known.piece.s, t: known.piece.t, f: known.piece.f, ...(known.piece.q ? { qi: known.piece.q } : {}) });
    }
    if (!ok || !parts.length) continue;
    let img = null;
    if (pk.img) {
      const im = await images(await fullOf(pk), [['s', 96, 60], ['t', 480, 70], ['h', 1200, 90], ['q', 800, 82]]);
      if (im) img = { s: im.s, t: im.t, f: im.h, q: im.q };
    }
    packs.push({ id: pk.id, name: pk.name || '', price: Number(pk.price) || 0, order: pk.order || 0, img, parts });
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
  console.log(`${models.length} modèles, ${packs.length} packs, ${models.reduce((t, m) => t + m.pieces.length, 0)} pièces en stock, ${json === prev ? 'aucun changement' : 'catalogue mis à jour'}`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
// rafraîchissement manuel du catalogue
// rafraîchissement
// vérification après migration des photos

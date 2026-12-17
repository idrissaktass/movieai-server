// routes/atlas.js — Ülke sinemaları ("Atlas").
// Elle hazırlanmış ülkeler (data/atlas.js) zengin sayfa döner; diğer ülkeler TMDB'den otomatik.
// TMDB yanıtları bellekte 24 saat önbelleklenir: içerik nadiren değişir, sayfa hızlı açılır.
import "dotenv/config";
import express from "express";
import fetch from "node-fetch";
import { CURATED } from "../data/atlas.js";

const router = express.Router();

const TMDB_KEY = process.env.TMDB_API_KEY || "404bc2a47139c3a5d826814f03794b21";
const TMDB_BASE = "https://api.themoviedb.org/3";
const DAY = 24 * 60 * 60 * 1000;

// Elle hazırlanmamış ama sineması güçlü ülkeler (otomatik sayfa)
const MORE_COUNTRIES = [
  ["IN", "India"], ["DE", "Germany"], ["ES", "Spain"], ["MX", "Mexico"], ["BR", "Brazil"],
  ["CN", "China"], ["HK", "Hong Kong"], ["TW", "Taiwan"], ["DK", "Denmark"], ["SE", "Sweden"],
  ["GB", "United Kingdom"], ["RU", "Russia"], ["PL", "Poland"], ["AR", "Argentina"],
  ["IE", "Ireland"], ["NO", "Norway"], ["GR", "Greece"], ["TH", "Thailand"], ["EG", "Egypt"],
  ["NG", "Nigeria"],
].map(([iso, name]) => ({ iso, name }));

/* ─────────────── Önbellek ─────────────── */
const cache = new Map(); // key → { value, expires } | { promise }

function cached(key, ttl, loader) {
  const hit = cache.get(key);
  if (hit?.value !== undefined && hit.expires > Date.now()) return Promise.resolve(hit.value);
  if (hit?.promise) return hit.promise;
  const promise = loader()
    .then((value) => {
      cache.set(key, { value, expires: Date.now() + ttl });
      return value;
    })
    .catch((err) => {
      cache.delete(key);
      throw err;
    });
  cache.set(key, { promise });
  return promise;
}

const tmdb = async (path, params = {}) => {
  const qs = new URLSearchParams({ api_key: TMDB_KEY, language: "en-US", ...params });
  const r = await fetch(`${TMDB_BASE}${path}?${qs}`);
  if (!r.ok) throw new Error(`TMDB ${path} ${r.status}`);
  return r.json();
};

// Aynı anda en fazla N istek (TMDB'yi boğmamak için)
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/* ─────────────── Film / kişi kartları ─────────────── */
const slimFilm = (d) => ({
  id: d.id,
  title: d.title,
  original_title: d.original_title,
  release_date: d.release_date,
  poster_path: d.poster_path,
  backdrop_path: d.backdrop_path,
  vote_average: d.vote_average,
  vote_count: d.vote_count,
  overview: d.overview,
  runtime: d.runtime ?? null,
  production_countries: d.production_countries,
});

const film = (id) =>
  cached(`movie:${id}`, DAY, async () => slimFilm(await tmdb(`/movie/${id}`))).catch(() => null);

const person = (id) =>
  cached(`person:${id}`, DAY, async () => {
    const d = await tmdb(`/person/${id}`);
    return { profile_path: d.profile_path };
  }).catch(() => ({ profile_path: null }));

async function filmsById(ids) {
  const list = await mapLimit(ids, 8, (id) => film(id));
  return list.filter(Boolean);
}

/* ─────────────── Elle hazırlanmış ülke ─────────────── */
const allIdsOf = (c) => [
  ...new Set([
    ...c.startHere.map((s) => s.id),
    ...c.eras.flatMap((e) => e.films),
    ...c.directors.flatMap((d) => d.films),
    ...c.hiddenGems,
  ]),
];

async function curatedSummary(c) {
  return cached(`summary:${c.iso}`, DAY, async () => {
    const start = await filmsById(c.startHere.map((s) => s.id));
    const withBackdrop = start.find((f) => f.backdrop_path);
    return {
      iso: c.iso,
      name: c.name,
      demonym: c.demonym,
      color: c.color,
      tagline: c.tagline,
      backdrop_path: withBackdrop?.backdrop_path || null,
      posters: start.map((f) => f.poster_path).filter(Boolean).slice(0, 3),
      filmIds: allIdsOf(c),
    };
  });
}

async function curatedPage(c) {
  return cached(`page:${c.iso}`, DAY, async () => {
    const ids = allIdsOf(c);
    const films = await filmsById(ids);
    const byId = new Map(films.map((f) => [f.id, f]));
    const pick = (list) => list.map((id) => byId.get(id)).filter(Boolean);

    const directors = await Promise.all(
      c.directors.map(async (d) => ({
        id: d.id,
        name: d.name,
        note: d.note,
        profile_path: (await person(d.id)).profile_path,
        films: pick(d.films),
      }))
    );

    const startHere = c.startHere
      .map((s) => (byId.get(s.id) ? { ...byId.get(s.id), note: s.note } : null))
      .filter(Boolean);

    return {
      curated: true,
      iso: c.iso,
      name: c.name,
      demonym: c.demonym,
      color: c.color,
      tagline: c.tagline,
      intro: c.intro,
      backdrop_path: startHere.find((f) => f.backdrop_path)?.backdrop_path || null,
      startHere,
      eras: c.eras.map((e) => ({ title: e.title, years: e.years, text: e.text, films: pick(e.films) })),
      directors,
      hiddenGems: pick(c.hiddenGems),
      filmIds: ids,
    };
  });
}

/* ─────────────── Otomatik ülke ─────────────── */
const countryNames = () =>
  cached("countries", 7 * DAY, async () => {
    const list = await tmdb("/configuration/countries");
    return new Map(list.map((c) => [c.iso_3166_1, c.english_name]));
  });

async function discover(iso, params) {
  const d = await tmdb("/discover/movie", {
    with_origin_country: iso,
    include_adult: "false",
    ...params,
  });
  return (d.results || []).filter((m) => m.poster_path).map(slimFilm);
}

async function autoPage(iso) {
  return cached(`auto:${iso}`, DAY, async () => {
    const names = await countryNames().catch(() => new Map());
    const name = names.get(iso) || MORE_COUNTRIES.find((c) => c.iso === iso)?.name || iso;
    const recentFrom = `${new Date().getFullYear() - 6}-01-01`;

    let [best, popular, recent] = await Promise.all([
      discover(iso, { sort_by: "vote_average.desc", "vote_count.gte": "300" }),
      discover(iso, { sort_by: "popularity.desc", "vote_count.gte": "50" }),
      discover(iso, { sort_by: "vote_average.desc", "vote_count.gte": "100", "primary_release_date.gte": recentFrom }),
    ]);
    // Küçük sinemalarda 300 oy eşiği çok yüksek kalabilir
    if (best.length < 6) best = await discover(iso, { sort_by: "vote_average.desc", "vote_count.gte": "30" });

    const sections = [
      { key: "best", title: `The best of ${name}`, films: best.slice(0, 15) },
      { key: "recent", title: "Recent standouts", films: recent.slice(0, 15) },
      { key: "popular", title: "Popular right now", films: popular.slice(0, 15) },
    ].filter((s) => s.films.length);

    return {
      curated: false,
      iso,
      name,
      backdrop_path: best.find((f) => f.backdrop_path)?.backdrop_path || null,
      sections,
    };
  });
}

/* ─────────────── Haftanın ülkesi ─────────────── */
function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / DAY + 1) / 7) + d.getUTCFullYear() * 53;
}

/* ─────────────── ROUTES ─────────────── */
/** GET /api/atlas → haftanın ülkesi + elle hazırlanmış ülkeler + diğer ülkeler */
router.get("/", async (_req, res) => {
  try {
    const curated = await Promise.all(CURATED.map(curatedSummary));
    const week = curated[isoWeek() % curated.length];
    res.json({ week, curated, more: MORE_COUNTRIES });
  } catch (err) {
    console.error("ATLAS LIST ERROR:", err);
    res.status(500).json({ error: "Atlas unavailable" });
  }
});

/** GET /api/atlas/:iso → ülke sayfası */
router.get("/:iso", async (req, res) => {
  const iso = String(req.params.iso || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(iso)) return res.status(400).json({ error: "Invalid country code" });

  try {
    const c = CURATED.find((x) => x.iso === iso);
    res.json(c ? await curatedPage(c) : await autoPage(iso));
  } catch (err) {
    console.error("ATLAS PAGE ERROR:", iso, err);
    res.status(500).json({ error: "Country unavailable" });
  }
});

export default router;

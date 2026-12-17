// routes/tonight.js
// "Bu akşam ne izlesem?" — 3 soru (mood / süre / kiminle) → sıralanmış film listesi.
// Adaylar TMDB'den gelir (uydurma film olmaz), AI sadece aralarından seçip "neden" yazar.
// AI cevap vermezse kural tabanlı sıralama + şablon açıklama ile devam eder.
import "dotenv/config"; // ESM'de importlar server.js'deki dotenv.config()'den önce çalışır
import express from "express";
import fetch from "node-fetch";
import OpenAI from "openai";
import jwt from "jsonwebtoken";
import User from "../models/User.js";
import { resolvePremium } from "../utils/premium.js";

const router = express.Router();

const TMDB_KEY = process.env.TMDB_API_KEY || "404bc2a47139c3a5d826814f03794b21";
const TMDB_BASE = "https://api.themoviedb.org/3";
const DAILY_LIMIT = 3; // ücretsiz kullanıcı için günlük yeni oturum sayısı (değiştirmeler sayılmaz)
const AI_TIMEOUT_MS = 6000;

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: AI_TIMEOUT_MS, maxRetries: 0 })
  : null;

/* ─────────────── AUTH ─────────────── */
const authMiddleware = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: "Token yok" });
  try {
    const decoded = jwt.verify(header.split(" ")[1], process.env.JWT_SECRET);
    const user = await User.findById(decoded.id);
    if (!user) return res.status(401).json({ error: "Kullanıcı bulunamadı" });
    req.user = user;
    req.isPremium = await resolvePremium(user);
    next();
  } catch {
    return res.status(401).json({ error: "Geçersiz token" });
  }
};

/* ─────────────── SEÇENEK HARİTALARI ─────────────── */
// TMDB with_genres: "|" = VEYA
const MOODS = {
  fun:      { label: "light & fun",    genres: "35|10751|16|12" },
  tense:    { label: "on-edge",        genres: "53|80|9648" },
  mind:     { label: "mind-bending",   genres: "878|9648" },
  moving:   { label: "emotional",      genres: "18|10749" },
  thrill:   { label: "adrenaline",     genres: "28|12" },
  scary:    { label: "scary",          genres: "27" },
  surprise: { label: "surprise",       genres: null },
};

const TIMES = {
  short: { label: "under 1h40", lte: 100 },
  normal: { label: "around 2 hours", lte: 130 },
  any: { label: "no time limit", lte: null },
};

const COMPANY = {
  solo: { label: "watching alone" },
  partner: { label: "date night with a partner", without: "27" },
  friends: { label: "movie night with friends", minVotes: 1500 },
  family: { label: "family time", without: "27|53|80", certLte: "PG-13" },
};

const GENRE_NAMES = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime",
  99: "Documentary", 18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History",
  27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Sci-Fi",
  10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western",
};

// Onboarding'deki tür anahtarları → TMDB id
const ONBOARDING_GENRES = {
  action: 28, comedy: 35, drama: 18, horror: 27,
  "sci-fi": 878, romance: 10749, thriller: 53, animation: 16,
};

/* ─────────────── YARDIMCILAR ─────────────── */
const tmdb = async (path, params = {}) => {
  const qs = new URLSearchParams({ api_key: TMDB_KEY, language: "en-US", ...params });
  const r = await fetch(`${TMDB_BASE}${path}?${qs}`);
  if (!r.ok) throw new Error(`TMDB ${path} ${r.status}`);
  return r.json();
};

const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const today = () => new Date().toISOString().slice(0, 10);

function buildDiscoverParams({ mood, time, company, providers, region, world, country, relaxed, maxRuntime }) {
  const m = MOODS[mood] || MOODS.surprise;
  const c = COMPANY[company] || COMPANY.solo;
  const t = TIMES[time] || TIMES.any;

  const p = {
    include_adult: "false",
    "vote_count.gte": String(c.minVotes || (world ? 500 : 400)),
    "vote_average.gte": mood === "surprise" ? "7.3" : "6.6",
    "with_runtime.gte": "70",
  };

  if (m.genres) p.with_genres = m.genres;

  // Belirli bir ülke: kataloglar küçük, eşikleri düşür
  if (country) {
    p.with_origin_country = country;
    p["vote_count.gte"] = String(Math.min(c.minVotes || 120, 300));
    p["vote_average.gte"] = mood === "surprise" ? "7.0" : "6.3";
  }
  // Havuz boş kalırsa: ruh hali türlerini bırak, eşikleri gevşet (ülke korunur)
  if (relaxed) {
    delete p.with_genres;
    p["vote_count.gte"] = "50";
    p["vote_average.gte"] = "6.0";
  }

  const lte = maxRuntime || t.lte;
  if (lte) p["with_runtime.lte"] = String(lte);

  // Eşle/aileyle izlerken korku vb. çıkar (kullanıcı özellikle istemediyse)
  if (c.without && mood !== "scary") p.without_genres = c.without;
  if (c.certLte) {
    p.certification_country = "US";
    p["certification.lte"] = c.certLte;
  }

  if (providers?.length) {
    p.with_watch_providers = providers.join("|");
    p.watch_region = region;
    p.with_watch_monetization_types = "flatrate";
  }

  return p;
}

async function fetchCandidates(opts, excludeSet) {
  const base = buildDiscoverParams(opts);
  // Popüler + çok beğenilen karışımı: hem tanıdık hem kaliteli havuz
  const sorts = opts.world || opts.country
    ? ["vote_average.desc", "vote_average.desc", "popularity.desc", "popularity.desc"]
    : ["popularity.desc", "popularity.desc", "vote_average.desc"];

  const pages = sorts.map((sort_by, i) => ({
    ...base,
    sort_by,
    // Tek ülkenin kataloğu küçük: ilk iki sayfa yeterli, uzak sayfalar boş döner
    page: opts.country
      ? String(1 + (i % 2))
      : String(i % 2 === 0 ? 1 + Math.floor(Math.random() * 3) : 4 + Math.floor(Math.random() * 4)),
  }));

  const responses = await Promise.allSettled(pages.map((p) => tmdb("/discover/movie", p)));

  const seen = new Set();
  const pool = [];
  for (const r of responses) {
    if (r.status !== "fulfilled") continue;
    for (const m of r.value.results || []) {
      if (seen.has(m.id) || excludeSet.has(m.id) || !m.poster_path) continue;
      if (opts.world && !opts.country && m.original_language === "en") continue;
      seen.add(m.id);
      pool.push(m);
    }
  }
  return pool;
}

function heuristicScore(movie, tasteGenreIds) {
  let s = movie.vote_average || 0;
  s += Math.min(Math.log10((movie.vote_count || 1) + 1), 4) * 0.3;
  const overlap = (movie.genre_ids || []).filter((g) => tasteGenreIds.has(g)).length;
  s += overlap * 0.6;
  s += Math.random() * 0.8; // her seferinde aynı liste gelmesin
  return s;
}

const MOOD_PREFIX = {
  fun: "Easy, feel-good", tense: "Gripping", mind: "Mind-bending", moving: "Moving",
  thrill: "High-octane", scary: "Genuinely scary", surprise: "Acclaimed",
};

const fmtRuntime = (min) => (min ? `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m` : null);

// AI yokken kullanılan açıklama. Detaylar (süre, ülke, türler) çekildikten sonra çağrılır;
// index ile döndürülerek 3 kartta aynı cümle tekrar etmez.
function templateWhy(movie, opts, tasteGenreIds, index = 0) {
  const genreIds = movie.genres?.length ? movie.genres.map((g) => g.id) : movie.genre_ids || [];
  // Ruh haline uyan türler başa: "Mind-bending Sci-Fi", "Mind-bending Family" değil
  const moodGenres = new Set(String((MOODS[opts.mood] || {}).genres || "").split("|").map(Number));
  const genreNames = [...genreIds]
    .sort((a, b) => Number(moodGenres.has(b)) - Number(moodGenres.has(a)))
    .map((g) => GENRE_NAMES[g])
    .filter(Boolean)
    .slice(0, 2);
  const year = Number((movie.release_date || "").slice(0, 4)) || null;
  const votes = movie.vote_count || 0;
  const rating = movie.vote_average || 0;
  const thisYear = new Date().getFullYear();

  const head = `${MOOD_PREFIX[opts.mood] || MOOD_PREFIX.surprise} ${genreNames.join(" & ") || "pick"}`;

  const reasons = [];
  const tasteGenre = genreIds.find((g) => tasteGenreIds.has(g));
  if (tasteGenre) reasons.push(`because you love ${GENRE_NAMES[tasteGenre]}`);
  if (rating >= 8 && votes >= 5000) reasons.push(`one of the best-rated of its kind`);
  else if (rating >= 7.3 && votes >= 1000) reasons.push(`★${rating.toFixed(1)} from ${Math.floor(votes / 1000)}k+ viewers`);
  const origin = opts.country
    ? movie.production_countries?.find((c) => c.iso_3166_1 === opts.country)
    : opts.world && movie.original_language !== "en" ? movie.production_countries?.[0] : null;
  if (origin) reasons.push(`straight from ${origin.name}`);
  if (year && year >= thisYear - 1) reasons.push("a fresh release");
  else if (year && year < 1990) reasons.push(`a ${Math.floor(year / 10) * 10}s classic`);
  if (movie.runtime && movie.runtime <= 100) reasons.push(`only ${fmtRuntime(movie.runtime)}`);
  if (opts.company === "partner" && genreIds.includes(10749)) reasons.push("made for date night");
  if (opts.company === "friends" && votes >= 5000) reasons.push("a proven crowd-pleaser");
  if (opts.company === "family" && (genreIds.includes(16) || genreIds.includes(10751))) reasons.push("fun for all ages");

  if (!reasons.length) return head;
  return `${head} — ${reasons[index % reasons.length]}`;
}

async function aiRank(pool, opts, user, count) {
  if (!openai || pool.length === 0) return null;

  const likes = (user.likes || []).slice(-10).map((l) => l.title).filter(Boolean);
  const watched = (user.watched || []).slice(-10).map((w) => w.title).filter(Boolean);
  const dislikes = (user.dislikes || []).slice(-6).map((d) => d.title).filter(Boolean);
  const tp = user.tasteProfile || {};

  const candidates = pool.map((m) => ({
    id: m.id,
    title: m.title,
    year: (m.release_date || "").slice(0, 4),
    lang: m.original_language,
    genres: (m.genre_ids || []).map((g) => GENRE_NAMES[g]).filter(Boolean).join("/"),
    rating: m.vote_average,
    plot: (m.overview || "").slice(0, 160),
  }));

  const prompt = `You pick tonight's movie for one specific person. Pick the ${count} BEST candidates for them, best first.

Tonight: mood=${(MOODS[opts.mood] || MOODS.surprise).label}; time=${(TIMES[opts.time] || TIMES.any).label}; context=${(COMPANY[opts.company] || COMPANY.solo).label}${opts.country ? `; wants a film from country ${opts.country} (ISO code)` : opts.world ? "; wants world (non-English) cinema" : ""}.
Their taste:
- liked: ${likes.join(", ") || "unknown"}
- recently watched: ${watched.join(", ") || "unknown"}
- disliked: ${dislikes.join(", ") || "none"}
- favorite genre: ${GENRE_NAMES[tp.topGenre?.genreId] || "unknown"}; favorite director: ${tp.topDirector?.name || "unknown"}
- onboarding genres: ${(opts.tasteGenres || []).join(", ") || "unknown"}

Rules:
- Only use ids from CANDIDATES. Never invent movies.
- Vary the picks (do not return 3 near-identical films).
- "why": max 90 chars, second person, concrete. Tie it to a liked title, their taste or tonight's mood/context. No spoilers. No generic praise like "a must-watch".

Return JSON: {"picks":[{"id":123,"why":"..."}]}

CANDIDATES:
${JSON.stringify(candidates)}`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.7,
    response_format: { type: "json_object" },
    messages: [{ role: "user", content: prompt }],
  });

  const parsed = JSON.parse(response.choices[0].message.content || "{}");
  const byId = new Map(pool.map((m) => [m.id, m]));
  const picks = [];
  for (const p of parsed.picks || []) {
    const movie = byId.get(Number(p.id));
    if (movie && !picks.some((x) => x.movie.id === movie.id)) {
      picks.push({ movie, why: String(p.why || "").slice(0, 120) });
    }
  }
  return picks.length ? picks : null;
}

async function enrich(movie, region) {
  try {
    const d = await tmdb(`/movie/${movie.id}`, { append_to_response: "watch/providers,videos" });
    const regionProviders = d["watch/providers"]?.results?.[region] || null;
    const mapProv = (list) =>
      (list || []).map((p) => ({ id: p.provider_id, name: p.provider_name, logo: p.logo_path }));
    const trailer =
      (d.videos?.results || []).find((v) => v.site === "YouTube" && v.type === "Trailer") ||
      (d.videos?.results || []).find((v) => v.site === "YouTube");

    return {
      ...movie,
      runtime: d.runtime || null,
      genres: d.genres || [],
      production_countries: d.production_countries || [],
      backdrop_path: d.backdrop_path || movie.backdrop_path,
      trailerKey: trailer?.key || null,
      providers: regionProviders
        ? {
            link: regionProviders.link || null,
            stream: mapProv(regionProviders.flatrate),
            rent: mapProv(regionProviders.rent),
          }
        : null,
    };
  } catch {
    return { ...movie, runtime: null, genres: [], production_countries: [], trailerKey: null, providers: null };
  }
}

/* ─────────────── ROUTE ─────────────── */
/**
 * POST /api/tonight
 * body: { mood, time, company, providers:number[], region:"TR", world:boolean, country?:"IR",
 *         tasteGenres:string[], exclude:number[], fresh:boolean, count:number, maxRuntime?:number }
 * fresh=true → yeni oturum (ücretsiz kullanıcı limitinden düşer), false → değiştirme/yedek doldurma.
 */
router.post("/", authMiddleware, async (req, res) => {
  const {
    mood = "surprise",
    time = "any",
    company = "solo",
    providers = [],
    region: rawRegion = "US",
    world = false,
    country: rawCountry = null,
    tasteGenres = [],
    exclude = [],
    fresh = true,
    count: rawCount = 8,
    maxRuntime = null,
  } = req.body || {};

  const region = /^[A-Z]{2}$/.test(String(rawRegion).toUpperCase()) ? String(rawRegion).toUpperCase() : "US";
  const count = Math.min(Math.max(Number(rawCount) || 8, 1), 10);
  const country = /^[A-Z]{2}$/.test(String(rawCountry || "").toUpperCase()) ? String(rawCountry).toUpperCase() : null;
  const user = req.user;

  try {
    /* 1. Limit (sadece yeni oturumlar sayılır) */
    if (fresh && !req.isPremium) {
      if (!user.dailyUsage || user.dailyUsage.date !== today()) {
        user.dailyUsage = { count: 0, date: today() };
      }
      if (user.dailyUsage.count >= DAILY_LIMIT) {
        return res.json({ success: false, limitReached: true, remaining: 0 });
      }
    }

    /* 2. Hariç tutulacaklar: izlenen + beğenilmeyen + yakın zamanda önerilen + istemcinin gördükleri */
    const excludeSet = new Set([
      ...(user.watched || []).map((w) => w.movieId),
      ...(user.dislikes || []).map((d) => d.movieId),
      ...(user.recommendedHistory || []).slice(-30),
      ...(Array.isArray(exclude) ? exclude.map(Number) : []),
    ]);

    const opts = {
      mood, time, company, region, country, world: !country && !!world,
      providers: (Array.isArray(providers) ? providers : []).map(Number).filter(Boolean),
      tasteGenres: Array.isArray(tasteGenres) ? tasteGenres.slice(0, 5) : [],
      maxRuntime: Number(maxRuntime) || null,
    };

    /* 3. Aday havuzu (filtre çok darsa kademeli gevşet) */
    let pool = await fetchCandidates(opts, excludeSet);
    if (pool.length < count && opts.providers.length) {
      pool = pool.concat(await fetchCandidates({ ...opts, providers: [] }, new Set([...excludeSet, ...pool.map((m) => m.id)])));
    }
    if (pool.length < count && opts.country) {
      pool = pool.concat(await fetchCandidates({ ...opts, relaxed: true }, new Set([...excludeSet, ...pool.map((m) => m.id)])));
    }
    if (pool.length < count && opts.world) {
      pool = pool.concat(await fetchCandidates({ ...opts, world: false }, new Set([...excludeSet, ...pool.map((m) => m.id)])));
    }

    if (pool.length === 0) {
      return res.json({ success: true, results: [], remaining: null });
    }

    /* 4. Sıralama: AI (zevke göre) → olmazsa kural tabanlı */
    const tasteGenreIds = new Set(
      [
        ...opts.tasteGenres.map((g) => ONBOARDING_GENRES[g]),
        Number(user.tasteProfile?.topGenre?.genreId),
      ].filter(Boolean)
    );

    const ranked = [...pool].sort((a, b) => heuristicScore(b, tasteGenreIds) - heuristicScore(a, tasteGenreIds));
    const shortlist = ranked.slice(0, 24);

    // TMDB'nin with_runtime filtresi her zaman tutmuyor: süre sınırı varsa yedekli seç,
    // gerçek süreyi detaydan alıp aşağıda kendimiz filtreleyelim.
    const runtimeLimit = opts.maxRuntime || (TIMES[opts.time] || TIMES.any).lte;
    const want = count + (runtimeLimit ? 4 : 0);

    let picks = null;
    try {
      picks = await aiRank(shuffle(shortlist), opts, user, want);
    } catch (e) {
      console.log("TONIGHT AI fallback:", e.message);
    }
    picks = picks || [];
    // AI yoksa ya da az seçtiyse kalanı sıralı listeden tamamla
    for (const movie of shortlist) {
      if (picks.length >= want) break;
      if (!picks.some((p) => p.movie.id === movie.id)) picks.push({ movie, why: null });
    }
    picks = picks.slice(0, want);

    /* 5. Detaylar: süre, platformlar, fragman, ülkeler (paralel) */
    const enriched = await Promise.all(
      picks.map(async ({ movie, why }) => ({ ...(await enrich(movie, region)), why }))
    );
    const results = enriched
      .filter((m) => !runtimeLimit || !m.runtime || m.runtime <= runtimeLimit)
      .slice(0, count)
      .map((m, i) => ({ ...m, why: m.why || templateWhy(m, opts, tasteGenreIds, i) }));

    /* 6. Kullanım + geçmiş (sadece gösterilen ilk 3 geçmişe yazılır) */
    if (fresh && !req.isPremium) {
      user.dailyUsage.count += 1;
      user.markModified("dailyUsage");
    }
    const shown = results.slice(0, fresh ? 3 : 1).map((m) => m.id);
    user.recommendedHistory = [...(user.recommendedHistory || []), ...shown].slice(-50);
    await user.save();

    res.json({
      success: true,
      results,
      remaining: req.isPremium ? "unlimited" : DAILY_LIMIT - (user.dailyUsage?.count || 0),
    });
  } catch (err) {
    console.error("TONIGHT ERROR:", err);
    res.status(500).json({ success: false, error: "Could not build recommendations" });
  }
});

/** GET /api/tonight/usage → ücretsiz kullanıcının bugünkü kalan hakkı */
router.get("/usage", authMiddleware, (req, res) => {
  if (req.isPremium) return res.json({ isPremium: true, remaining: "unlimited", limit: null });
  const used = req.user.dailyUsage?.date === today() ? req.user.dailyUsage.count : 0;
  res.json({ isPremium: false, remaining: Math.max(DAILY_LIMIT - used, 0), limit: DAILY_LIMIT });
});

export default router;


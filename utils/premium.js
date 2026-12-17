// utils/premium.js
// Premium durumunun tek doğruluk kaynağı RevenueCat; DB'deki isPremium onun önbelleği.
// İstemcideki /premium/sync çağrısı kaçarsa (Render uyanırken zaman aşımı, ağ hatası…)
// DB "free" kalıp premium kullanıcıyı limite takabiliyordu. Bu yardımcı DB'yi kendi kendine düzeltir.
import "dotenv/config";
import axios from "axios";

export const ENTITLEMENT_ID = "moodflix-premium";
const RECHECK_MS = 5 * 60 * 1000; // aynı kullanıcı için RC'ye en fazla 5 dakikada bir sor
const lastCheck = new Map(); // userId -> zaman

/** RevenueCat'ten aktif entitlement durumunu getirir. Ulaşılamazsa reachable:false. */
export async function fetchRcPremium(appUserId) {
  if (!process.env.REVENUECAT_SECRET) {
    console.error("RC: REVENUECAT_SECRET is not set");
    return { reachable: false, active: false, expiresAt: null };
  }
  try {
    const { data } = await axios.get(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`,
      { headers: { Authorization: `Bearer ${process.env.REVENUECAT_SECRET}` }, timeout: 8000 }
    );
    const ent = data?.subscriber?.entitlements?.[ENTITLEMENT_ID] || null;
    // v1 API süresi dolmuş entitlement'ları da döner: sadece aktif olanı say
    const expiresAt = ent?.grace_period_expires_date || ent?.expires_date || null;
    const active = !!ent && (!expiresAt || new Date(expiresAt) > new Date());
    return { reachable: true, active, expiresAt: active ? expiresAt : null };
  } catch (err) {
    console.error("RC fetch error:", err.response?.status || "", err.response?.data || err.message);
    return { reachable: false, active: false, expiresAt: null };
  }
}

/** RC'ye sorar ve DB'yi günceller. Sonuç: güncel isPremium. */
export async function refreshUserPremium(user) {
  const id = String(user._id);
  lastCheck.set(id, Date.now());
  const rc = await fetchRcPremium(id);
  if (!rc.reachable) return !!user.isPremium; // RC'ye ulaşılamadıysa mevcut durumu koru
  if (!!user.isPremium !== rc.active || String(user.premiumExpiresAt || "") !== String(rc.expiresAt || "")) {
    user.isPremium = rc.active;
    user.premiumExpiresAt = rc.expiresAt;
    try {
      await user.save();
    } catch (e) {
      console.error("Premium DB save error:", e.message);
    }
    console.log(`Premium self-heal: user=${id} isPremium=${rc.active}`);
  }
  return rc.active;
}

/**
 * Auth middleware'lerinde kullanılır: DB'deki değeri döner, ama
 *  - DB "free" diyorsa (satın alma senkronu kaçmış olabilir) veya
 *  - DB "premium" diyor ama süresi geçmişse
 * RC'ye (kısıtlı sıklıkta) tekrar sorup DB'yi düzeltir.
 */
export async function resolvePremium(user) {
  const expired = user.isPremium && user.premiumExpiresAt && new Date(user.premiumExpiresAt) < new Date();
  if (user.isPremium && !expired) return true;
  const last = lastCheck.get(String(user._id)) || 0;
  if (Date.now() - last < RECHECK_MS) return !!user.isPremium && !expired;
  return refreshUserPremium(user);
}

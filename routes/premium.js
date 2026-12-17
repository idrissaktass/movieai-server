import express from "express";
import User from "../models/User.js"; // uzantı önemli olabilir (Node ESM’de .js)
import { refreshUserPremium } from "../utils/premium.js";

const router = express.Router();

/////////////////////////////////////////////////////
// 🔹 Premium sync: RevenueCat'e sorar, DB'yi günceller.
// RC erişilemezse mevcut DB değerini döner (frontend hata yemesin).
/////////////////////////////////////////////////////
router.post("/sync", async (req, res) => {
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: "userId is required" });

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    const isPremium = await refreshUserPremium(user);
    return res.json({ isPremium });
  } catch (err) {
    console.error("Premium sync error:", err.message);
    return res.status(500).json({ error: "Sync failed" });
  }
});

export default router;

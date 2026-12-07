package com.kurocat.pet

import android.content.Context
import org.json.JSONObject

data class KuroSkinOption(
    val id: String,
    val emoji: String,
    val name: String,
    val accentHex: Int
)

data class KuroNameTagEntry(
    val hidden: Boolean = false,
    val name: String = "",
    val material: String = "silver"
)

data class KuroFishingState(
    val active: Boolean = false,
    val ruleMode: String = "casual",
    val playMode: String = "companion",
    val reelMode: String = "bar",
    val sceneId: String = "boat",
    val typingCountEnabled: Boolean = false,
    val keysPerCast: Int = 500,
    val typingProgress: Int = 0,
    val typingTotalKeys: Int = 0,
    val fishingCasts: Int = 5,
    val caughtCount: Int = 0,
    val perfectCount: Int = 0,
    val luckyCastsLeft: Int = 0,
    val treatChicken: Int = 2,
    val treatSalmon: Int = 2,
    val treatLobster: Int = 2,
    val crownUnlocked: Boolean = false,
    val wearCrown: Boolean = false,
    val goldRodUnlocked: Boolean = false,
    val useGoldRod: Boolean = false,
    val dexDrumstick: Int = 0,
    val dexSalmon: Int = 0,
    val dexLobster: Int = 0,
    val dexCrown: Int = 0,
) {
    fun treatStock(flavor: String): Int = when (flavor) {
        "salmon" -> treatSalmon
        "lobster" -> treatLobster
        else -> treatChicken
    }
}

data class KuroKnittingState(
    val enabled: Boolean = true,
    val totalSeconds: Double = 0.0,
    val santaHatUnlocked: Boolean = false,
    val wearSantaHat: Boolean = false,
    val santaHatBubbleDismissed: Boolean = false,
    val sessionsCount: Int = 0,
)

object KuroPrefs {
    private const val PREF_NAME = "kurocat_prefs"
    private const val KEY_FISHING_STATE = "fishing_state_v1"
    private const val KEY_KNITTING_STATE = "knitting_state_v1"
    const val KEYS_PER_FISHING_CAST = 500
    const val INITIAL_FISHING_CASTS = 5
    const val KNITTING_TARGET_SECONDS = 5400.0

    val SKINS = listOf(
        KuroSkinOption("black", "🐈‍⬛", "小黑猫", 0xFFC8F538.toInt()),
        KuroSkinOption("ragdoll", "🐱", "布偶猫", 0xFF7AC7FF.toInt()),
        KuroSkinOption("orange-tabby", "🍊", "大橘猫", 0xFFFFAE42.toInt()),
        KuroSkinOption("calico", "🌸", "三花猫", 0xFFFF88B5.toInt()),
        KuroSkinOption("tuxedo", "🐄", "奶牛猫", 0xFFD8E2F0.toInt()),
        KuroSkinOption("siamese", "🤎", "暹罗猫", 0xFFD4A373.toInt()),
        KuroSkinOption("dafeiyu", "🐳", "大肥鱼", 0xFF5CC8FF.toInt()),
        KuroSkinOption("naiwa", "", "奶蛙", 0xFFFFE14D.toInt()),
    )

    private fun sp(ctx: Context) = ctx.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    fun getLanguage(ctx: Context): String = sp(ctx).getString("language", "auto") ?: "auto"
    fun setLanguage(ctx: Context, v: String) = sp(ctx).edit().putString("language", v).apply()

    fun getBreed(ctx: Context): String = sp(ctx).getString("breed", "black") ?: "black"
    fun setBreed(ctx: Context, v: String) = sp(ctx).edit().putString("breed", v).apply()

    fun getRenderMode(ctx: Context): String =
        when (val v = sp(ctx).getString("render_mode", "2d")) {
            "3d", "3d-flat", "2d" -> v
            else -> "2d"
        }

    fun setRenderMode(ctx: Context, v: String) {
        val norm = if (v == "3d" || v == "3d-flat") v else "2d"
        sp(ctx).edit().putString("render_mode", norm).apply()
    }

    fun getCollarColor(ctx: Context): String =
        when (val v = sp(ctx).getString("collar_color", "none")) {
            "red", "blue", "pink", "green" -> v
            else -> "none"
        }

    fun setCollarColor(ctx: Context, v: String) {
        val norm = if (v in setOf("red", "blue", "pink", "green")) v else "none"
        sp(ctx).edit().putString("collar_color", norm).apply()
    }

    private val VALID_TAG_MATERIALS = setOf(
        "silver", "gold", "rose", "cobalt", "obsidian", "cream", "crimson"
    )

    private fun normalizeTagName(raw: String): String {
        val cleaned = raw.trim().replace(Regex("\\s+"), " ")
        if (cleaned.isEmpty()) return ""
        val sb = StringBuilder()
        var cpCount = 0
        var i = 0
        while (i < cleaned.length && cpCount < 8) {
            val cp = cleaned.codePointAt(i)
            sb.appendCodePoint(cp)
            i += Character.charCount(cp)
            cpCount++
        }
        return sb.toString()
    }

    private fun normalizeTagMaterial(raw: String?): String {
        val norm = raw?.trim()?.lowercase() ?: "silver"
        return if (norm in VALID_TAG_MATERIALS) norm else "silver"
    }

    private fun loadCatNameTagsJson(ctx: Context): JSONObject {
        val raw = sp(ctx).getString("cat_name_tags", null) ?: return JSONObject()
        return try {
            JSONObject(raw)
        } catch (_: Throwable) {
            JSONObject()
        }
    }

    fun getCatNameTagEntry(ctx: Context, catId: String): KuroNameTagEntry {
        val id = catId.trim().ifEmpty { "black" }
        val map = loadCatNameTagsJson(ctx)
        val obj = map.optJSONObject(id) ?: return KuroNameTagEntry()
        return KuroNameTagEntry(
            hidden = obj.optBoolean("hidden", false),
            name = normalizeTagName(obj.optString("name", "")),
            material = normalizeTagMaterial(obj.optString("material", "silver")),
        )
    }

    fun isNameTagHidden(ctx: Context, catId: String): Boolean =
        getCatNameTagEntry(ctx, catId).hidden

    fun setNameTagHidden(ctx: Context, catId: String, hidden: Boolean) {
        val id = catId.trim().ifEmpty { "black" }
        if (id == "dafeiyu") return
        val map = loadCatNameTagsJson(ctx)
        val cur = map.optJSONObject(id)
        val next = JSONObject().apply {
            put("hidden", hidden)
            if (cur != null && cur.has("name")) {
                put("name", normalizeTagName(cur.optString("name", "")))
            }
            put("material", normalizeTagMaterial(cur?.optString("material", "silver")))
        }
        map.put(id, next)
        sp(ctx).edit().putString("cat_name_tags", map.toString()).apply()
    }

    fun getCatNameTagsJsonObject(ctx: Context): JSONObject {
        val raw = loadCatNameTagsJson(ctx)
        val out = JSONObject()
        val keys = raw.keys()
        while (keys.hasNext()) {
            val k = keys.next().trim()
            if (k.isEmpty() || k == "dafeiyu") continue
            val obj = raw.optJSONObject(k) ?: continue
            val clean = JSONObject().apply {
                put("hidden", obj.optBoolean("hidden", false))
                if (obj.has("name")) {
                    put("name", normalizeTagName(obj.optString("name", "")))
                }
                put("material", normalizeTagMaterial(obj.optString("material", "silver")))
            }
            out.put(k, clean)
        }
        return out
    }

    fun isLaoWuHandoverEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("lao_wu_handover", true)
    fun setLaoWuHandoverEnabled(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("lao_wu_handover", v).apply()

    fun normalizeTreatFlavor(raw: String?): String =
        when (raw) {
            "salmon", "lobster" -> raw
            else -> "chicken"
        }

    fun getTreatFlavor(ctx: Context): String =
        normalizeTreatFlavor(sp(ctx).getString("treat_flavor", "chicken"))

    fun setTreatFlavor(ctx: Context, v: String) {
        val norm = normalizeTreatFlavor(v)
        sp(ctx).edit().putString("treat_flavor", norm).apply()
    }

    // ---- 3D & 2D Sailboat Fishing Persistent State (Desktop V5.1.9 Schema Parity) ----

    private fun normalizeFishingRuleMode(raw: String?, legacyTypingEnabled: Boolean = false): String =
        when (raw) {
            "focus", "anti_slack", "anti-slack" -> "focus"
            else -> "casual"
        }

    private fun sanitizeFishingState(state: KuroFishingState): KuroFishingState {
        val crownUnlocked = state.crownUnlocked
        val goldRodUnlocked = state.goldRodUnlocked || crownUnlocked
        val ruleMode = normalizeFishingRuleMode(state.ruleMode, state.typingCountEnabled)
        return state.copy(
            ruleMode = ruleMode,
            playMode = if (state.playMode == "manual") "manual" else "companion",
            reelMode = "bar",
            sceneId = "boat",
            typingCountEnabled = ruleMode == "focus",
            keysPerCast = KEYS_PER_FISHING_CAST,
            typingProgress = state.typingProgress.coerceIn(0, KEYS_PER_FISHING_CAST - 1),
            typingTotalKeys = state.typingTotalKeys.coerceAtLeast(0),
            fishingCasts = state.fishingCasts.coerceAtLeast(0),
            caughtCount = state.caughtCount.coerceAtLeast(0),
            perfectCount = state.perfectCount.coerceAtLeast(0),
            luckyCastsLeft = state.luckyCastsLeft.coerceAtLeast(0),
            treatChicken = state.treatChicken.coerceAtLeast(0),
            treatSalmon = state.treatSalmon.coerceAtLeast(0),
            treatLobster = state.treatLobster.coerceAtLeast(0),
            crownUnlocked = crownUnlocked,
            wearCrown = crownUnlocked && state.wearCrown,
            goldRodUnlocked = goldRodUnlocked,
            useGoldRod = goldRodUnlocked && state.useGoldRod,
            dexDrumstick = state.dexDrumstick.coerceAtLeast(0),
            dexSalmon = state.dexSalmon.coerceAtLeast(0),
            dexLobster = state.dexLobster.coerceAtLeast(0),
            dexCrown = state.dexCrown.coerceAtLeast(0),
        )
    }

    fun parseFishingStateJson(raw: String?, fallback: KuroFishingState = KuroFishingState()): KuroFishingState {
        if (raw.isNullOrBlank()) return sanitizeFishingState(fallback)
        return try {
            val obj = JSONObject(raw)
            val bag = obj.optJSONObject("treatBag")
            val ing = obj.optJSONObject("ingredients")
            val dex = obj.optJSONObject("dexCounts")
            val legacyIngChicken = (ing?.optInt("chicken", 0) ?: 0).coerceAtLeast(0)
            val legacyIngSalmon = (ing?.optInt("salmon", 0) ?: 0).coerceAtLeast(0)
            val legacyIngLobster = (ing?.optInt("lobster", 0) ?: 0).coerceAtLeast(0)
            val crownUnlocked = obj.optBoolean("crownUnlocked", fallback.crownUnlocked)
            val goldRodUnlocked = obj.optBoolean("goldRodUnlocked", fallback.goldRodUnlocked) || crownUnlocked
            val useGoldRod = if (goldRodUnlocked) {
                if (obj.has("useGoldRod")) obj.optBoolean("useGoldRod", true) else true
            } else {
                false
            }
            val parsedRuleMode = if (obj.has("ruleMode")) {
                normalizeFishingRuleMode(obj.optString("ruleMode", ""))
            } else {
                normalizeFishingRuleMode(fallback.ruleMode)
            }
            sanitizeFishingState(
                KuroFishingState(
                    active = obj.optBoolean("active", false),
                    ruleMode = parsedRuleMode,
                    playMode = obj.optString("playMode", fallback.playMode),
                    reelMode = "bar",
                    sceneId = "boat",
                    typingCountEnabled = parsedRuleMode == "focus",
                    keysPerCast = KEYS_PER_FISHING_CAST,
                    typingProgress = obj.optInt("typingProgress", fallback.typingProgress),
                    typingTotalKeys = obj.optInt("typingTotalKeys", fallback.typingTotalKeys),
                    fishingCasts = obj.optInt("fishingCasts", fallback.fishingCasts),
                    caughtCount = obj.optInt("caughtCount", fallback.caughtCount),
                    perfectCount = obj.optInt("perfectCount", fallback.perfectCount),
                    luckyCastsLeft = obj.optInt("luckyCastsLeft", fallback.luckyCastsLeft),
                    treatChicken = (bag?.optInt("chicken", fallback.treatChicken) ?: fallback.treatChicken) + legacyIngChicken,
                    treatSalmon = (bag?.optInt("salmon", fallback.treatSalmon) ?: fallback.treatSalmon) + legacyIngSalmon,
                    treatLobster = (bag?.optInt("lobster", fallback.treatLobster) ?: fallback.treatLobster) + legacyIngLobster,
                    crownUnlocked = crownUnlocked,
                    wearCrown = crownUnlocked && obj.optBoolean("wearCrown", fallback.wearCrown),
                    goldRodUnlocked = goldRodUnlocked,
                    useGoldRod = useGoldRod,
                    dexDrumstick = dex?.optInt("drumstick", fallback.dexDrumstick) ?: fallback.dexDrumstick,
                    dexSalmon = dex?.optInt("salmon", fallback.dexSalmon) ?: fallback.dexSalmon,
                    dexLobster = dex?.optInt("lobster", fallback.dexLobster) ?: fallback.dexLobster,
                    dexCrown = dex?.optInt("crown", fallback.dexCrown) ?: fallback.dexCrown,
                )
            )
        } catch (_: Throwable) {
            sanitizeFishingState(fallback)
        }
    }

    fun fishingStateToJson(state: KuroFishingState, forceInactive: Boolean = false): JSONObject {
        val clean = sanitizeFishingState(state)
        return JSONObject().apply {
            put("active", if (forceInactive) false else clean.active)
            put("ruleMode", clean.ruleMode)
            put("playMode", clean.playMode)
            put("reelMode", "bar")
            put("sceneId", "boat")
            put("typingCountEnabled", clean.typingCountEnabled)
            put("keysPerCast", KEYS_PER_FISHING_CAST)
            put("typingProgress", clean.typingProgress)
            put("typingTotalKeys", clean.typingTotalKeys)
            put("fishingCasts", clean.fishingCasts)
            put("caughtCount", clean.caughtCount)
            put("perfectCount", clean.perfectCount)
            put("luckyCastsLeft", clean.luckyCastsLeft)
            put("ingredients", JSONObject().apply {
                put("chicken", 0)
                put("salmon", 0)
                put("lobster", 0)
            })
            put("treatBag", JSONObject().apply {
                put("chicken", clean.treatChicken)
                put("salmon", clean.treatSalmon)
                put("lobster", clean.treatLobster)
            })
            put("crownUnlocked", clean.crownUnlocked)
            put("wearCrown", clean.wearCrown)
            put("goldRodUnlocked", clean.goldRodUnlocked)
            put("useGoldRod", clean.useGoldRod)
            put("dexCounts", JSONObject().apply {
                put("drumstick", clean.dexDrumstick)
                put("salmon", clean.dexSalmon)
                put("lobster", clean.dexLobster)
                put("crown", clean.dexCrown)
            })
        }
    }

    fun getFishingState(ctx: Context): KuroFishingState {
        val raw = sp(ctx).getString(KEY_FISHING_STATE, null)
        return parseFishingStateJson(raw, KuroFishingState()).copy(active = false)
    }

    fun saveFishingState(ctx: Context, state: KuroFishingState) {
        val json = fishingStateToJson(state, forceInactive = true).toString()
        sp(ctx).edit().putString(KEY_FISHING_STATE, json).apply()
    }

    fun mergeFishingStateFromJson(ctx: Context, jsonStr: String): KuroFishingState {
        val cur = getFishingState(ctx)
        val parsed = parseFishingStateJson(jsonStr, cur)
        saveFishingState(ctx, parsed)
        if (parsed.wearCrown && !cur.wearCrown) {
            val curKnitting = getKnittingState(ctx)
            if (curKnitting.wearSantaHat) {
                saveKnittingState(ctx, curKnitting.copy(wearSantaHat = false))
            }
        }
        return parsed
    }

    fun setFishingPlayMode(ctx: Context, mode: String): KuroFishingState {
        val next = getFishingState(ctx).copy(playMode = if (mode == "manual") "manual" else "companion")
        saveFishingState(ctx, next)
        return next
    }

    fun setFishingRuleMode(ctx: Context, mode: String): KuroFishingState {
        val normalized = normalizeFishingRuleMode(mode, false)
        val next = getFishingState(ctx).copy(
            ruleMode = normalized,
            typingCountEnabled = normalized == "focus"
        )
        saveFishingState(ctx, next)
        return next
    }

    fun setFishingTypingCountEnabled(ctx: Context, enabled: Boolean): KuroFishingState =
        setFishingRuleMode(ctx, if (enabled) "focus" else "casual")

    fun setFishingWearCrown(ctx: Context, wear: Boolean): KuroFishingState {
        val cur = getFishingState(ctx)
        val next = if (cur.crownUnlocked) cur.copy(wearCrown = wear) else cur.copy(wearCrown = false)
        saveFishingState(ctx, next)
        if (next.wearCrown) {
            val curKnitting = getKnittingState(ctx)
            if (curKnitting.wearSantaHat) {
                saveKnittingState(ctx, curKnitting.copy(wearSantaHat = false))
            }
        }
        return next
    }

    fun setFishingUseGoldRod(ctx: Context, use: Boolean): KuroFishingState {
        val cur = getFishingState(ctx)
        val next = if (cur.goldRodUnlocked) cur.copy(useGoldRod = use) else cur.copy(useGoldRod = false)
        saveFishingState(ctx, next)
        return next
    }

    fun consumeTreatForFeeding(ctx: Context, flavor: String): Pair<Boolean, KuroFishingState> {
        val norm = normalizeTreatFlavor(flavor)
        val cur = getFishingState(ctx)
        if (cur.treatStock(norm) < 1) {
            return false to cur
        }
        val next = when (norm) {
            "salmon" -> cur.copy(treatSalmon = (cur.treatSalmon - 1).coerceAtLeast(0))
            "lobster" -> cur.copy(treatLobster = (cur.treatLobster - 1).coerceAtLeast(0))
            else -> cur.copy(treatChicken = (cur.treatChicken - 1).coerceAtLeast(0))
        }
        saveFishingState(ctx, next)
        return true to next
    }

    // ---- Rest-Time 1.5h Knitted Santa Hat Persistent State (Desktop Schema Parity) ----

    private fun sanitizeKnittingState(state: KuroKnittingState): KuroKnittingState {
        val cleanSeconds = if (state.totalSeconds.isFinite() && state.totalSeconds > 0.0) {
            state.totalSeconds.coerceAtMost(KNITTING_TARGET_SECONDS * 99.0)
        } else {
            0.0
        }
        val unlocked = state.santaHatUnlocked || cleanSeconds >= KNITTING_TARGET_SECONDS
        val wearHat = unlocked && state.wearSantaHat
        val bubbleDismissed = unlocked && state.santaHatBubbleDismissed
        return state.copy(
            enabled = state.enabled,
            totalSeconds = cleanSeconds,
            santaHatUnlocked = unlocked,
            wearSantaHat = wearHat,
            santaHatBubbleDismissed = bubbleDismissed,
            sessionsCount = state.sessionsCount.coerceAtLeast(0),
        )
    }

    fun parseKnittingStateJson(
        raw: String?,
        fallback: KuroKnittingState = KuroKnittingState()
    ): KuroKnittingState {
        if (raw.isNullOrBlank()) return sanitizeKnittingState(fallback)
        return try {
            val obj = JSONObject(raw)
            val enabled = if (obj.has("enabled")) {
                obj.optBoolean("enabled", fallback.enabled)
            } else {
                fallback.enabled
            }
            val parsedSecRaw = if (obj.has("totalSeconds")) {
                obj.optDouble("totalSeconds", fallback.totalSeconds)
            } else {
                fallback.totalSeconds
            }
            val parsedSec = if (parsedSecRaw.isFinite() && parsedSecRaw > 0.0) parsedSecRaw else 0.0
            val totalSeconds = maxOf(fallback.totalSeconds, parsedSec)
            val santaHatUnlocked =
                fallback.santaHatUnlocked ||
                obj.optBoolean("santaHatUnlocked", false) ||
                totalSeconds >= KNITTING_TARGET_SECONDS
            val wearSantaHat = if (obj.has("wearSantaHat")) {
                obj.optBoolean("wearSantaHat", fallback.wearSantaHat)
            } else {
                fallback.wearSantaHat
            }
            val santaHatBubbleDismissed =
                fallback.santaHatBubbleDismissed ||
                obj.optBoolean("santaHatBubbleDismissed", false)
            val parsedSessions = if (obj.has("sessionsCount")) {
                obj.optInt("sessionsCount", fallback.sessionsCount).coerceAtLeast(0)
            } else {
                fallback.sessionsCount
            }
            val sessionsCount = maxOf(fallback.sessionsCount, parsedSessions)
            sanitizeKnittingState(
                KuroKnittingState(
                    enabled = enabled,
                    totalSeconds = totalSeconds,
                    santaHatUnlocked = santaHatUnlocked,
                    wearSantaHat = wearSantaHat,
                    santaHatBubbleDismissed = santaHatBubbleDismissed,
                    sessionsCount = sessionsCount,
                )
            )
        } catch (_: Throwable) {
            sanitizeKnittingState(fallback)
        }
    }

    fun knittingStateToJson(state: KuroKnittingState): JSONObject {
        val clean = sanitizeKnittingState(state)
        return JSONObject().apply {
            put("enabled", clean.enabled)
            put("totalSeconds", clean.totalSeconds)
            put("santaHatUnlocked", clean.santaHatUnlocked)
            put("wearSantaHat", clean.wearSantaHat)
            put("santaHatBubbleDismissed", clean.santaHatBubbleDismissed)
            put("sessionsCount", clean.sessionsCount)
        }
    }

    fun getKnittingState(ctx: Context): KuroKnittingState {
        val raw = sp(ctx).getString(KEY_KNITTING_STATE, null)
        return parseKnittingStateJson(raw, KuroKnittingState())
    }

    fun saveKnittingState(ctx: Context, state: KuroKnittingState) {
        val json = knittingStateToJson(state).toString()
        sp(ctx).edit().putString(KEY_KNITTING_STATE, json).apply()
    }

    fun mergeKnittingStateFromJson(ctx: Context, rawJson: String): KuroKnittingState {
        val cur = getKnittingState(ctx)
        val parsed = parseKnittingStateJson(rawJson, cur)
        saveKnittingState(ctx, parsed)
        if (parsed.wearSantaHat) {
            val curFishing = getFishingState(ctx)
            if (curFishing.wearCrown) {
                saveFishingState(ctx, curFishing.copy(wearCrown = false))
            }
        }
        return parsed
    }

    fun setKnittingWearSantaHat(ctx: Context, wear: Boolean): KuroKnittingState {
        val cur = getKnittingState(ctx)
        val next = if (cur.santaHatUnlocked) cur.copy(wearSantaHat = wear) else cur.copy(wearSantaHat = false)
        saveKnittingState(ctx, next)
        if (next.wearSantaHat) {
            val curFishing = getFishingState(ctx)
            if (curFishing.wearCrown) {
                saveFishingState(ctx, curFishing.copy(wearCrown = false))
            }
        }
        return next
    }

    fun getLayout(ctx: Context): String =
        when (val v = sp(ctx).getString("layout", "65")) {
            "65", "98", "108", "macbook" -> v
            else -> "65"
        }

    fun setLayout(ctx: Context, v: String) {
        val norm = if (v in setOf("65", "98", "108", "macbook")) v else "65"
        sp(ctx).edit().putString("layout", norm).apply()
    }

    fun getOrientation(ctx: Context): String = sp(ctx).getString("orientation", "cat") ?: "cat"
    fun setOrientation(ctx: Context, v: String) = sp(ctx).edit().putString("orientation", v).apply()

    fun getScale(ctx: Context): Float = sp(ctx).getFloat("scale", 0.78f).coerceIn(0.35f, 1.40f)
    fun setScale(ctx: Context, v: Float) =
        sp(ctx).edit().putFloat("scale", v.coerceIn(0.35f, 1.40f)).apply()

    fun getOpacity(ctx: Context): Float = sp(ctx).getFloat("opacity", 1.0f).coerceIn(0.20f, 1.0f)
    fun setOpacity(ctx: Context, v: Float) =
        sp(ctx).edit().putFloat("opacity", v.coerceIn(0.20f, 1.0f)).apply()

    fun isShowKeyBubbles(ctx: Context): Boolean = sp(ctx).getBoolean("show_bubbles", true)
    fun setShowKeyBubbles(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("show_bubbles", v).apply()

    fun isShowMouse(ctx: Context): Boolean = sp(ctx).getBoolean("show_mouse", true)
    fun setShowMouse(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("show_mouse", v).apply()

    fun isSoundEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("sound_enabled", true)
    fun setSoundEnabled(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("sound_enabled", v).apply()

    fun isTypingSoundEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("typing_sound_enabled", false)
    fun setTypingSoundEnabled(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("typing_sound_enabled", v).apply()

    fun isPrivacyGuardEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("privacy_guard", true)
    fun setPrivacyGuardEnabled(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("privacy_guard", v).apply()

    fun isTouchThroughLocked(ctx: Context): Boolean = sp(ctx).getBoolean("touch_through", false)
    fun setTouchThroughLocked(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("touch_through", v).apply()

    fun isHeadphonesEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("headphones", false)
    fun setHeadphonesEnabled(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("headphones", v).apply()

    fun getGamepadMode(ctx: Context): String =
        when (val v = sp(ctx).getString("gamepad_mode", "auto")) {
            "on", "off" -> v
            else -> "auto"
        }

    fun setGamepadMode(ctx: Context, v: String) {
        val norm = if (v == "on" || v == "off") v else "auto"
        sp(ctx).edit().putString("gamepad_mode", norm).apply()
    }

    fun isTabletEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("tablet_mode", false)
    fun setTabletEnabled(ctx: Context, v: Boolean) =
        sp(ctx).edit().putBoolean("tablet_mode", v).apply()

    fun getTailKeyMode(ctx: Context): String =
        when (val v = sp(ctx).getString("tail_key_mode", "smart")) {
            "smart", "edge", "off" -> v
            else -> "smart"
        }

    fun setTailKeyMode(ctx: Context, v: String) {
        val normalized = if (v == "edge" || v == "off") v else "smart"
        sp(ctx).edit().putString("tail_key_mode", normalized).apply()
    }

    fun getFpsCap(ctx: Context): Int =
        if (sp(ctx).getInt("fps_cap", 0) == 30) 30 else 0

    fun setFpsCap(ctx: Context, v: Int) =
        sp(ctx).edit().putInt("fps_cap", if (v == 30) 30 else 0).apply()

    fun getOverlayX(ctx: Context, defaultX: Int): Int = sp(ctx).getInt("overlay_x", defaultX)
    fun getOverlayY(ctx: Context, defaultY: Int): Int = sp(ctx).getInt("overlay_y", defaultY)
    fun setOverlayPos(ctx: Context, x: Int, y: Int) =
        sp(ctx).edit().putInt("overlay_x", x).putInt("overlay_y", y).apply()

    fun clearOverlayPos(ctx: Context) =
        sp(ctx).edit().remove("overlay_x").remove("overlay_y").apply()

    fun nextBreed(ctx: Context): String {
        val cur = getBreed(ctx)
        val idx = SKINS.indexOfFirst { it.id == cur }
        val next = SKINS[(idx + 1) % SKINS.size].id
        setBreed(ctx, next)
        return next
    }

    fun toJsJson(
        ctx: Context,
        privacyActive: Boolean = false,
        audioMuted: Boolean = false,
        hostRole: String = "preview",
        countTypingKeys: Boolean = true
    ): String {
        return JSONObject().apply {
            put("catBreed", getBreed(ctx))
            put("renderMode", getRenderMode(ctx))
            put("collarColor", getCollarColor(ctx))
            put("catNameTags", getCatNameTagsJsonObject(ctx))
            put("laoWuHandover", isLaoWuHandoverEnabled(ctx))
            put("treatFlavor", getTreatFlavor(ctx))
            put("keyboardLayout", getLayout(ctx))
            put("keyboardOrientation", getOrientation(ctx))
            put("opacity", getOpacity(ctx).toDouble())
            put("showKeyBubbles", isShowKeyBubbles(ctx))
            put("soundEnabled", !audioMuted && isSoundEnabled(ctx))
            put("typingSoundEnabled", !audioMuted && isTypingSoundEnabled(ctx))
            put("audioMuted", audioMuted)
            put("privacyMode", privacyActive && isPrivacyGuardEnabled(ctx))
            put("headphones", isHeadphonesEnabled(ctx))
            put("gamepadMode", getGamepadMode(ctx))
            put("tabletMode", if (isTabletEnabled(ctx)) "on" else "off")
            put("tailKeyMode", getTailKeyMode(ctx))
            put("fpsCap", getFpsCap(ctx))
            put("showMouse", isShowMouse(ctx))
            put("language", getLanguage(ctx))
            put("resolvedLocale", KuroI18n.resolveLocale(ctx))
            put("hostRole", hostRole)
            put("countTypingKeys", countTypingKeys)
            put("fishingState", fishingStateToJson(getFishingState(ctx), forceInactive = true))
            put("knittingState", knittingStateToJson(getKnittingState(ctx)))
        }.toString()
    }
}

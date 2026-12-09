use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SUPPORTED_SKILL_API_VERSION: u32 = 1;
const MAX_SKILL_PACK_BYTES: usize = 512 * 1024;
const MAX_SKILL_STORAGE_BYTES: usize = 64 * 1024;

/// Multi-source skill registry & package mirrors:
/// 1. Official kurocat.org (Cloudflare edge cached)
/// 2. Tencent Cloud CNB China mainland mirror (`skills-mirror` branch on `cnb.cool/kurocat/KuroCat`)
/// 3. GitHub raw fallback (`qianyiai/KuroCat-Skills`)
const SKILL_MIRRORS: &[(&str, &str)] = &[
    ("kurocat.org", "https://kurocat.org/skills-cdn"),
    (
        "cnb.cool",
        "https://cnb.cool/kurocat/KuroCat/-/git/raw/skills-mirror/dist",
    ),
    (
        "github",
        "https://raw.githubusercontent.com/qianyiai/KuroCat-Skills/main/dist",
    ),
];

const ALLOWED_PERMISSIONS: &[&str] = &[
    "activity.daily_stats",
    "pet.snapshot",
    "pet.meta",
    "storage.local",
    "image.export",
    "pet.reminder",
];

static SKILLS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn skills_lock() -> &'static Mutex<()> {
    SKILLS_LOCK.get_or_init(|| Mutex::new(()))
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn skills_root_dir() -> PathBuf {
    crate::config::app_data_dir().join("skills")
}

fn installed_index_path() -> PathBuf {
    skills_root_dir().join("installed.json")
}

fn pack_file_path(skill_id: &str) -> PathBuf {
    skills_root_dir()
        .join("packs")
        .join(format!("{}.kcskill.json", sanitize_skill_id(skill_id)))
}

fn storage_file_path(skill_id: &str) -> PathBuf {
    skills_root_dir()
        .join("storage")
        .join(format!("{}.json", sanitize_skill_id(skill_id)))
}

pub fn sanitize_skill_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
            if out.len() >= 64 {
                break;
            }
        }
    }
    out
}

pub fn current_platform_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// Accepts raw code (`KCS-DAILY-STATS`), lowercase (`kcs-daily-stats`),
/// wrapped text (`「KCS-DAILY-STATS」`), or a skills URL (`https://kurocat.org/skills/?code=KCS-DAILY-STATS`).
pub fn normalize_skill_code(raw: &str) -> Result<String, String> {
    let trimmed = raw
        .trim()
        .trim_matches(|c: char| matches!(c, '`' | '"' | '\'' | '「' | '」' | '【' | '】' | ' ' | '\t' | '\n' | '\r'));

    // Extract `?code=...` or `#KCS-...` from pasted URLs
    let candidate = if let Some(pos) = trimmed.to_ascii_uppercase().find("KCS-") {
        let slice = &trimmed[pos..];
        let end = slice
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .unwrap_or(slice.len());
        &slice[..end]
    } else {
        trimmed
    };

    let upper = candidate.to_ascii_uppercase();
    if !upper.starts_with("KCS-") || upper.len() < 7 || upper.len() > 40 {
        return Err("无效的技能码，请粘贴以 KCS- 开头的技能码（例如 KCS-DAILY-STATS）".to_string());
    }
    if !upper
        .chars()
        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err("技能码包含非法字符，请检查后重试".to_string());
    }
    Ok(upper)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillWindowSpec {
    #[serde(default = "default_win_w")]
    pub width: f64,
    #[serde(default = "default_win_h")]
    pub height: f64,
    #[serde(default = "default_true")]
    pub resizable: bool,
    #[serde(default = "default_min_w")]
    pub min_width: f64,
    #[serde(default = "default_min_h")]
    pub min_height: f64,
}

fn default_win_w() -> f64 {
    500.0
}
fn default_win_h() -> f64 {
    790.0
}
fn default_min_w() -> f64 {
    420.0
}
fn default_min_h() -> f64 {
    580.0
}
fn default_true() -> bool {
    true
}

impl Default for SkillWindowSpec {
    fn default() -> Self {
        Self {
            width: default_win_w(),
            height: default_win_h(),
            resizable: true,
            min_width: default_min_w(),
            min_height: default_min_h(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRegistryEntry {
    pub id: String,
    pub code: String,
    pub version: String,
    #[serde(default = "default_api_v1")]
    pub api_version: u32,
    #[serde(default = "default_min_client")]
    pub min_client_version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub official: bool,
    #[serde(default)]
    pub platforms: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default = "default_true")]
    pub offline_only: bool,
    #[serde(default)]
    pub name: BTreeMap<String, String>,
    #[serde(default)]
    pub tagline: BTreeMap<String, String>,
    #[serde(default)]
    pub privacy_note: BTreeMap<String, String>,
    #[serde(default)]
    pub source_url: String,
    pub pack_file: String,
    pub pack_sha256: String,
    #[serde(default)]
    pub pack_bytes: usize,
    #[serde(default)]
    pub icon_svg: String,
    #[serde(default)]
    pub window: SkillWindowSpec,
}

fn default_api_v1() -> u32 {
    1
}
fn default_min_client() -> String {
    "5.2.3".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillRegistryDoc {
    schema_version: u32,
    #[serde(default)]
    skills: Vec<SkillRegistryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillPackage {
    pub schema_version: u32,
    pub id: String,
    pub code: String,
    pub version: String,
    pub api_version: u32,
    pub min_client_version: String,
    pub manifest: serde_json::Value,
    pub bundle_html: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSkillMeta {
    pub id: String,
    pub code: String,
    pub version: String,
    pub api_version: u32,
    pub min_client_version: String,
    pub author: String,
    pub official: bool,
    pub enabled: bool,
    pub permissions: Vec<String>,
    pub name: BTreeMap<String, String>,
    pub tagline: BTreeMap<String, String>,
    pub source_url: String,
    pub icon_svg: String,
    pub pack_sha256: String,
    pub installed_source: String,
    pub installed_at: u64,
    #[serde(default)]
    pub window: SkillWindowSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct InstalledIndex {
    #[serde(default = "default_api_v1")]
    schema_version: u32,
    #[serde(default)]
    skills: Vec<InstalledSkillMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstallResult {
    pub skill: InstalledSkillMeta,
    pub updated: bool,
    pub mirror_used: String,
    pub installed: Vec<InstalledSkillMeta>,
}

fn write_file_atomic(path: &PathBuf, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建技能目录: {e}"))?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes).map_err(|e| format!("写入技能临时文件失败: {e}"))?;
    if fs::rename(&tmp, path).is_err() {
        fs::write(path, bytes).map_err(|e| format!("写入技能文件失败: {e}"))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

fn load_installed_index_unlocked() -> InstalledIndex {
    let path = installed_index_path();
    let Ok(raw) = fs::read_to_string(&path) else {
        return InstalledIndex::default();
    };
    serde_json::from_str::<InstalledIndex>(&raw).unwrap_or_default()
}

fn save_installed_index_unlocked(idx: &InstalledIndex) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(idx).map_err(|e| format!("序列化技能列表失败: {e}"))?;
    write_file_atomic(&installed_index_path(), &bytes)
}

fn has_enabled_activity_skill(idx: &InstalledIndex) -> bool {
    idx.skills.iter().any(|s| {
        s.enabled
            && s.permissions
                .iter()
                .any(|p| p == "activity.daily_stats")
    })
}

pub fn sync_activity_tracking_flag() {
    let enabled = {
        let _guard = skills_lock().lock();
        let idx = load_installed_index_unlocked();
        has_enabled_activity_skill(&idx)
    };
    crate::activity_stats::set_tracking_enabled(enabled);
}

pub fn list_installed_skills() -> Vec<InstalledSkillMeta> {
    let _guard = skills_lock().lock();
    load_installed_index_unlocked().skills
}

pub fn get_installed_skill(skill_id: &str) -> Option<InstalledSkillMeta> {
    let clean = sanitize_skill_id(skill_id);
    let _guard = skills_lock().lock();
    load_installed_index_unlocked()
        .skills
        .into_iter()
        .find(|s| s.id == clean)
}

pub fn has_enabled_reminder_skill() -> Option<InstalledSkillMeta> {
    let _guard = skills_lock().lock();
    load_installed_index_unlocked().skills.into_iter().find(|s| {
        s.enabled
            && s.permissions.iter().any(|p| p == "pet.reminder")
            && s.permissions.iter().any(|p| p == "activity.daily_stats")
    })
}

fn validate_entry_compatibility(
    entry: &SkillRegistryEntry,
    current_client_ver: &str,
) -> Result<(), String> {
    if entry.api_version > SUPPORTED_SKILL_API_VERSION {
        return Err(format!(
            "该技能需要新版技能引擎（API v{}），请先更新 KuroCat 至 v{} 及以上版本",
            entry.api_version, entry.min_client_version
        ));
    }
    if crate::updater::parse_semver(current_client_ver)
        < crate::updater::parse_semver(&entry.min_client_version)
    {
        return Err(format!(
            "该技能需要 KuroCat v{} 及以上版本（当前 v{}），请先检查更新",
            entry.min_client_version, current_client_ver
        ));
    }
    let plat = current_platform_name();
    if !entry.platforms.is_empty() && !entry.platforms.iter().any(|p| p.eq_ignore_ascii_case(plat)) {
        return Err(format!("该技能暂不支持当前操作系统 ({})", plat));
    }
    for perm in &entry.permissions {
        if !ALLOWED_PERMISSIONS.contains(&perm.as_str()) {
            return Err(format!("技能声明了不受支持的权限: {}", perm));
        }
    }
    let clean_pack = entry.pack_file.trim();
    if clean_pack.is_empty()
        || clean_pack.contains("..")
        || clean_pack.starts_with('/')
        || clean_pack.contains('\\')
    {
        return Err("技能包路径不合法".to_string());
    }
    let sha = entry.pack_sha256.trim().to_ascii_lowercase();
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("技能清单缺少有效的 SHA-256 校验值".to_string());
    }
    Ok(())
}

fn verify_and_parse_pack(
    raw_pack: &str,
    entry: &SkillRegistryEntry,
) -> Result<SkillPackage, String> {
    if raw_pack.len() > MAX_SKILL_PACK_BYTES {
        return Err("技能包超过 512 KB 安全体积限制".to_string());
    }
    let actual_sha = crate::updater::sha256_hex(raw_pack.as_bytes());
    let expected_sha = entry.pack_sha256.trim().to_ascii_lowercase();
    if actual_sha != expected_sha {
        return Err(format!(
            "技能包完整性校验失败（SHA-256 不匹配：期望 {}…，实际 {}…）",
            &expected_sha[..12],
            &actual_sha[..12]
        ));
    }
    let pkg: SkillPackage =
        serde_json::from_str(raw_pack).map_err(|e| format!("技能包 JSON 解析失败: {e}"))?;
    if pkg.schema_version != 1 {
        return Err("不支持的技能包格式版本".to_string());
    }
    if pkg.id != entry.id || !pkg.code.eq_ignore_ascii_case(&entry.code) {
        return Err("技能包内部 ID/技能码与清单不一致".to_string());
    }
    if pkg.bundle_html.trim().is_empty() {
        return Err("技能包内容为空".to_string());
    }
    Ok(pkg)
}

fn fetch_registry_with_fallback() -> Result<(SkillRegistryDoc, usize, String), String> {
    let mut errs = Vec::new();
    for (idx, (label, base)) in SKILL_MIRRORS.iter().enumerate() {
        let url = format!("{}/registry.json", base.trim_end_matches('/'));
        match crate::updater::fetch_text_from_url(&url, 3_500, 6_000) {
            Ok(text) => match serde_json::from_str::<SkillRegistryDoc>(&text) {
                Ok(doc) if doc.schema_version == 1 => {
                    return Ok((doc, idx, (*label).to_string()));
                }
                Ok(_) => errs.push(format!("{}: 索引版本不兼容", label)),
                Err(e) => errs.push(format!("{}: 索引解析失败({})", label, e)),
            },
            Err(e) => errs.push(format!("{}: {}", label, e)),
        }
    }
    Err(format!(
        "无法连接技能仓库（已尝试官方与腾讯云 CNB 兜底：{}）",
        errs.join("；")
    ))
}

fn fetch_pack_with_fallback(
    preferred_mirror_idx: usize,
    entry: &SkillRegistryEntry,
) -> Result<(String, String), String> {
    let mut order: Vec<usize> = Vec::with_capacity(SKILL_MIRRORS.len());
    if preferred_mirror_idx < SKILL_MIRRORS.len() {
        order.push(preferred_mirror_idx);
    }
    for i in 0..SKILL_MIRRORS.len() {
        if !order.contains(&i) {
            order.push(i);
        }
    }

    let mut errs = Vec::new();
    for idx in order {
        let (label, base) = SKILL_MIRRORS[idx];
        let url = format!(
            "{}/{}",
            base.trim_end_matches('/'),
            entry.pack_file.trim_start_matches('/')
        );
        match crate::updater::fetch_text_from_url(&url, 4_000, 10_000) {
            Ok(raw) => match verify_and_parse_pack(&raw, entry) {
                Ok(_) => return Ok((raw, (*label).to_string())),
                Err(e) => errs.push(format!("{}: {}", label, e)),
            },
            Err(e) => errs.push(format!("{}: {}", label, e)),
        }
    }
    Err(format!(
        "下载技能包失败（已尝试官方与 CNB 兜底：{}）",
        errs.join("；")
    ))
}

pub fn install_skill_by_code(raw_code: &str) -> Result<SkillInstallResult, String> {
    let code = normalize_skill_code(raw_code)?;
    let (registry, winner_idx, _reg_mirror) = fetch_registry_with_fallback()?;
    let entry = registry
        .skills
        .iter()
        .find(|s| s.code.eq_ignore_ascii_case(&code))
        .ok_or_else(|| format!("未找到技能码 {}，请确认已复制完整官方技能码", code))?;

    validate_entry_compatibility(entry, crate::updater::CURRENT_VERSION)?;
    let (raw_pack, mirror_used) = fetch_pack_with_fallback(winner_idx, entry)?;

    let clean_id = sanitize_skill_id(&entry.id);
    if clean_id.is_empty() {
        return Err("技能 ID 无效".to_string());
    }

    let (meta, updated, installed) = {
        let _guard = skills_lock()
            .lock()
            .map_err(|_| "Skills lock poisoned".to_string())?;
        write_file_atomic(&pack_file_path(&clean_id), raw_pack.as_bytes())?;

        let mut idx = load_installed_index_unlocked();
        let existing_pos = idx.skills.iter().position(|s| s.id == clean_id);
        let prev_enabled = existing_pos.map(|p| idx.skills[p].enabled).unwrap_or(true);
        let updated = existing_pos.is_some();

        let meta = InstalledSkillMeta {
            id: clean_id.clone(),
            code: entry.code.to_ascii_uppercase(),
            version: entry.version.clone(),
            api_version: entry.api_version,
            min_client_version: entry.min_client_version.clone(),
            author: entry.author.clone(),
            official: entry.official,
            enabled: prev_enabled,
            permissions: entry.permissions.clone(),
            name: entry.name.clone(),
            tagline: entry.tagline.clone(),
            source_url: entry.source_url.clone(),
            icon_svg: entry.icon_svg.clone(),
            pack_sha256: entry.pack_sha256.to_ascii_lowercase(),
            installed_source: mirror_used.clone(),
            installed_at: now_unix_secs(),
            window: entry.window.clone(),
        };

        if let Some(pos) = existing_pos {
            idx.skills[pos] = meta.clone();
        } else {
            idx.skills.push(meta.clone());
        }
        save_installed_index_unlocked(&idx)?;
        let tracking = has_enabled_activity_skill(&idx);
        crate::activity_stats::set_tracking_enabled(tracking);
        (meta, updated, idx.skills)
    };

    #[cfg(not(test))]
    {
        let ping_id = meta.id.clone();
        let ping_code = meta.code.clone();
        let _ = std::thread::Builder::new()
            .name("kuro-skill-dl-ping".to_string())
            .spawn(move || {
                let body = serde_json::json!({
                    "targetType": "skill",
                    "id": ping_id,
                    "shortCode": ping_code,
                })
                .to_string();
                crate::updater::post_json_fire_and_forget(
                    "https://kurocat.org/api/v1/adopts",
                    &body,
                );
            });
    }

    Ok(SkillInstallResult {
        skill: meta,
        updated,
        mirror_used,
        installed,
    })
}

pub fn set_skill_enabled(skill_id: &str, enabled: bool) -> Result<Vec<InstalledSkillMeta>, String> {
    let clean = sanitize_skill_id(skill_id);
    let _guard = skills_lock()
        .lock()
        .map_err(|_| "Skills lock poisoned".to_string())?;
    let mut idx = load_installed_index_unlocked();
    let Some(item) = idx.skills.iter_mut().find(|s| s.id == clean) else {
        return Err("未找到指定技能".to_string());
    };
    item.enabled = enabled;
    save_installed_index_unlocked(&idx)?;
    crate::activity_stats::set_tracking_enabled(has_enabled_activity_skill(&idx));
    Ok(idx.skills)
}

pub fn uninstall_skill(skill_id: &str) -> Result<Vec<InstalledSkillMeta>, String> {
    let clean = sanitize_skill_id(skill_id);
    let _guard = skills_lock()
        .lock()
        .map_err(|_| "Skills lock poisoned".to_string())?;
    let mut idx = load_installed_index_unlocked();
    idx.skills.retain(|s| s.id != clean);
    save_installed_index_unlocked(&idx)?;
    let _ = fs::remove_file(pack_file_path(&clean));
    let _ = fs::remove_file(storage_file_path(&clean));
    crate::activity_stats::set_tracking_enabled(has_enabled_activity_skill(&idx));
    Ok(idx.skills)
}

pub fn load_skill_package(skill_id: &str) -> Result<SkillPackage, String> {
    let clean = sanitize_skill_id(skill_id);
    let _guard = skills_lock()
        .lock()
        .map_err(|_| "Skills lock poisoned".to_string())?;
    let idx = load_installed_index_unlocked();
    let Some(meta) = idx.skills.iter().find(|s| s.id == clean) else {
        return Err("技能未安装".to_string());
    };
    let raw = fs::read_to_string(pack_file_path(&clean))
        .map_err(|e| format!("读取本地技能包失败: {e}"))?;
    let actual_sha = crate::updater::sha256_hex(raw.as_bytes());
    if actual_sha != meta.pack_sha256 {
        return Err("本地技能包已被修改或损坏，请重新安装".to_string());
    }
    serde_json::from_str::<SkillPackage>(&raw).map_err(|e| format!("解析本地技能包失败: {e}"))
}

pub fn get_skill_storage(skill_id: &str, key: &str) -> Result<serde_json::Value, String> {
    let clean = sanitize_skill_id(skill_id);
    let clean_key = key.trim();
    if clean_key.is_empty() || clean_key.len() > 64 {
        return Err("无效的存储键名".to_string());
    }
    let _guard = skills_lock()
        .lock()
        .map_err(|_| "Skills lock poisoned".to_string())?;
    let path = storage_file_path(&clean);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Ok(serde_json::Value::Null);
    };
    let map: BTreeMap<String, serde_json::Value> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(map.get(clean_key).cloned().unwrap_or(serde_json::Value::Null))
}

pub fn set_skill_storage(
    skill_id: &str,
    key: &str,
    value: serde_json::Value,
) -> Result<(), String> {
    let clean = sanitize_skill_id(skill_id);
    let clean_key = key.trim();
    if clean_key.is_empty() || clean_key.len() > 64 {
        return Err("无效的存储键名".to_string());
    }
    let _guard = skills_lock()
        .lock()
        .map_err(|_| "Skills lock poisoned".to_string())?;
    let path = storage_file_path(&clean);
    let mut map: BTreeMap<String, serde_json::Value> = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if value.is_null() {
        map.remove(clean_key);
    } else {
        map.insert(clean_key.to_string(), value);
    }
    let bytes = serde_json::to_vec(&map).map_err(|e| format!("序列化技能配置失败: {e}"))?;
    if bytes.len() > MAX_SKILL_STORAGE_BYTES {
        return Err("技能本地存储超出 64 KB 上限".to_string());
    }
    write_file_atomic(&path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_skill_code_supports_plain_and_urls() {
        assert_eq!(
            normalize_skill_code("  kcs-daily-stats ").unwrap(),
            "KCS-DAILY-STATS"
        );
        assert_eq!(
            normalize_skill_code("https://kurocat.org/skills/?code=KCS-DAILY-STATS&ref=x").unwrap(),
            "KCS-DAILY-STATS"
        );
        assert_eq!(
            normalize_skill_code("「KCS-DAILY-STATS」").unwrap(),
            "KCS-DAILY-STATS"
        );
        assert!(normalize_skill_code("KC3D-ABC123").is_err());
        assert!(normalize_skill_code("KCS-").is_err());
    }

    #[test]
    fn compatibility_rejects_newer_client_or_api_or_bad_sha() {
        let mut entry = SkillRegistryEntry {
            id: "daily-typing-report".to_string(),
            code: "KCS-DAILY-STATS".to_string(),
            version: "1.0.0".to_string(),
            api_version: 1,
            min_client_version: "5.2.3".to_string(),
            author: "KuroCat".to_string(),
            license: "MIT".to_string(),
            official: true,
            platforms: vec![current_platform_name().to_string()],
            permissions: vec!["activity.daily_stats".to_string()],
            offline_only: true,
            name: BTreeMap::new(),
            tagline: BTreeMap::new(),
            privacy_note: BTreeMap::new(),
            source_url: "https://github.com/qianyiai/KuroCat-Skills".to_string(),
            pack_file: "packs/daily-typing-report@1.0.0.kcskill.json".to_string(),
            pack_sha256: "a".repeat(64),
            pack_bytes: 1024,
            icon_svg: String::new(),
            window: SkillWindowSpec::default(),
        };

        assert!(validate_entry_compatibility(&entry, "5.2.3").is_ok());
        assert!(validate_entry_compatibility(&entry, "5.2.2").is_err());

        entry.api_version = 2;
        assert!(validate_entry_compatibility(&entry, "5.3.0").is_err());
        entry.api_version = 1;

        entry.permissions.push("system.shell".to_string());
        assert!(validate_entry_compatibility(&entry, "5.3.0").is_err());
    }

    #[test]
    fn verify_pack_rejects_tampered_sha256() {
        let pack_json = r#"{"schemaVersion":1,"id":"daily-typing-report","code":"KCS-DAILY-STATS","version":"1.0.0","apiVersion":1,"minClientVersion":"5.2.3","manifest":{},"bundleHtml":"<html></html>"}"#;
        let real_sha = crate::updater::sha256_hex(pack_json.as_bytes());
        let mut entry = SkillRegistryEntry {
            id: "daily-typing-report".to_string(),
            code: "KCS-DAILY-STATS".to_string(),
            version: "1.0.0".to_string(),
            api_version: 1,
            min_client_version: "5.2.3".to_string(),
            author: "KuroCat".to_string(),
            license: "MIT".to_string(),
            official: true,
            platforms: vec![current_platform_name().to_string()],
            permissions: vec!["activity.daily_stats".to_string()],
            offline_only: true,
            name: BTreeMap::new(),
            tagline: BTreeMap::new(),
            privacy_note: BTreeMap::new(),
            source_url: String::new(),
            pack_file: "packs/test.kcskill.json".to_string(),
            pack_sha256: real_sha,
            pack_bytes: pack_json.len(),
            icon_svg: String::new(),
            window: SkillWindowSpec::default(),
        };
        assert!(verify_and_parse_pack(pack_json, &entry).is_ok());
        entry.pack_sha256 = "0".repeat(64);
        assert!(verify_and_parse_pack(pack_json, &entry).is_err());
    }

    #[test]
    #[ignore = "requires live internet access to kurocat.org & CNB mirrors"]
    fn live_fetch_and_verify_daily_stats_from_official_and_cnb() {
        let (reg, idx, mirror_label) = fetch_registry_with_fallback().expect("fetch registry");
        assert!(
            reg.skills.iter().any(|s| s.code == "KCS-DAILY-STATS"),
            "missing KCS-DAILY-STATS in {}",
            mirror_label
        );
        let entry = reg
            .skills
            .iter()
            .find(|s| s.code == "KCS-DAILY-STATS")
            .unwrap();
        validate_entry_compatibility(entry, "5.2.3").expect("compat check");
        // Verify winning mirror pack download + SHA-256
        let (raw1, used1) = fetch_pack_with_fallback(idx, entry).expect("fetch primary pack");
        let pkg1 = verify_and_parse_pack(&raw1, entry).expect("verify primary pack");
        assert_eq!(pkg1.code, "KCS-DAILY-STATS");
        assert!(!used1.is_empty());
        // Explicitly verify Tencent CNB fallback mirror (index 1) + SHA-256
        let (raw_cnb, used_cnb) = fetch_pack_with_fallback(1, entry).expect("fetch CNB pack");
        assert_eq!(used_cnb, "cnb.cool");
        assert_eq!(raw1, raw_cnb);
    }
}

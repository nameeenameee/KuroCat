/// Custom 3D character model helpers isolated from `lib.rs` to keep upstream merges clean.

pub fn is_custom_model_breed(cat_breed: &str) -> bool {
    cat_breed == "chibi-catgirl" || cat_breed == "mint"
}

fn dist_sq_to_segment_2d(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let abx = bx - ax;
    let aby = by - ay;
    let len_sq = abx * abx + aby * aby;
    let t = if len_sq > 1e-9 {
        (((px - ax) * abx + (py - ay) * aby) / len_sq).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let cx = ax + abx * t;
    let cy = ay + aby * t;
    (px - cx) * (px - cx) + (py - cy) * (py - cy)
}

/// Interactive silhouette hit-test for custom 3D character models (currently chibi-catgirl).
pub fn is_over_interactive_silhouette(rx: f64, ry: f64, layout: &str) -> (bool, bool) {
    // Chibi catgirl head/hood centered at her actual screen position (ry ~ 0.36..0.58)
    let girl_cx = match layout {
        "108" => 0.53,
        "98" => 0.54,
        _ => 0.55,
    };
    let dx_head = (rx - girl_cx) / 0.13;
    let dy_head = (ry - 0.47) / 0.11;
    let over_head = (dx_head * dx_head + dy_head * dy_head) <= 1.0;

    // Torso, arms & skirt (ry ~ 0.52..0.74)
    let dx_body = (rx - girl_cx) / 0.16;
    let dy_body = (ry - 0.63) / 0.11;
    let over_body = (dx_body * dx_body + dy_body * dy_body) <= 1.0;

    // Boots peeking below the keyboard (ry ~ 0.78..0.92)
    let over_boots = rx >= (girl_cx - 0.09) && rx <= (girl_cx + 0.09) && ry >= 0.78 && ry <= 0.92;

    // Tight diagonal capsules hugging her left & right twintails
    let r_hair_sq = 0.065 * 0.065;
    let over_hair_l =
        dist_sq_to_segment_2d(rx, ry, girl_cx - 0.10, 0.50, 0.14, 0.74) <= r_hair_sq;
    let over_hair_r =
        dist_sq_to_segment_2d(rx, ry, girl_cx + 0.10, 0.50, 0.86, 0.62) <= r_hair_sq;

    let over_desk = match layout {
        "108" => rx >= 0.08 && rx <= 0.94 && ry >= 0.65 && ry <= 0.90,
        "98" => rx >= 0.10 && rx <= 0.94 && ry >= 0.65 && ry <= 0.89,
        _ => rx >= 0.12 && rx <= 0.92 && ry >= 0.65 && ry <= 0.89,
    };

    let over_girl = over_head || over_body || over_boots;
    (over_girl || over_hair_l || over_hair_r || over_desk, over_girl)
}

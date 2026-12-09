use serde::{Deserialize, Serialize};

/// Custom 3D character model helpers isolated from `lib.rs` to keep upstream merges clean.

pub fn is_custom_model_breed(cat_breed: &str) -> bool {
    cat_breed == "chibi-catgirl" || cat_breed == "mint"
}

/// Extra logical window height (CSS px) for tall custom 3D models like Mint.
pub fn extra_window_height(cat_breed: &str) -> f64 {
    if cat_breed == "mint" {
        110.0
    } else {
        0.0
    }
}

/// Live normalized `[0..1] x [0..1]` viewport hit regions projected from the active 3D model
/// and desk so the OS click-through / cursor-capture hitbox always hugs the rendered silhouette.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomModelHitRegions {
    /// `[cx, cy, rx, ry]`
    pub head: [f64; 4],
    /// `[cx, cy, rx, ry]`
    pub torso: [f64; 4],
    /// `[ax, ay, bx, by, r]`
    pub arm_l: [f64; 5],
    /// `[ax, ay, bx, by, r]`
    pub arm_r: [f64; 5],
    /// `[min_x, min_y, max_x, max_y]`
    pub legs: [f64; 4],
    /// `[ax, ay, bx, by, r]` (zero-radius when unused)
    pub tail: [f64; 5],
    /// `[min_x, min_y, max_x, max_y]`
    pub desk: [f64; 4],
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

fn in_ellipse(px: f64, py: f64, [cx, cy, rx, ry]: [f64; 4]) -> bool {
    if rx <= 1e-6 || ry <= 1e-6 {
        return false;
    }
    let dx = (px - cx) / rx;
    let dy = (py - cy) / ry;
    dx * dx + dy * dy <= 1.0
}

fn in_capsule(px: f64, py: f64, [ax, ay, bx, by, r]: [f64; 5]) -> bool {
    if r <= 1e-6 {
        return false;
    }
    dist_sq_to_segment_2d(px, py, ax, ay, bx, by) <= r * r
}

fn in_box(px: f64, py: f64, [min_x, min_y, max_x, max_y]: [f64; 4]) -> bool {
    px >= min_x && px <= max_x && py >= min_y && py <= max_y
}

/// Interactive silhouette hit-test for custom 3D character models (`chibi-catgirl`, `mint`).
pub fn is_over_interactive_silhouette(
    rx: f64,
    ry: f64,
    layout: &str,
    cat_breed: &str,
    live_regions: Option<CustomModelHitRegions>,
) -> (bool, bool) {
    if let Some(reg) = live_regions {
        let over_girl = in_ellipse(rx, ry, reg.head)
            || in_ellipse(rx, ry, reg.torso)
            || in_capsule(rx, ry, reg.arm_l)
            || in_capsule(rx, ry, reg.arm_r)
            || in_box(rx, ry, reg.legs);
        let over_tail = in_capsule(rx, ry, reg.tail);
        let over_desk = in_box(rx, ry, reg.desk);
        return (over_girl || over_tail || over_desk, over_girl);
    }

    if cat_breed == "mint" {
        let girl_cx = match layout {
            "108" => 0.54,
            "98" => 0.54,
            _ => 0.55,
        };
        let over_head = in_ellipse(rx, ry, [girl_cx, 0.43, 0.12, 0.10]);
        let over_body = in_ellipse(rx, ry, [girl_cx, 0.61, 0.16, 0.12]);
        let over_legs = in_box(rx, ry, [girl_cx - 0.10, 0.80, girl_cx + 0.10, 1.0]);
        let over_tail = in_capsule(rx, ry, [girl_cx + 0.12, 0.63, girl_cx + 0.28, 0.48, 0.06]);
        let over_desk = match layout {
            "108" => in_box(rx, ry, [0.22, 0.67, 0.87, 0.85]),
            "98" => in_box(rx, ry, [0.20, 0.68, 0.90, 0.87]),
            _ => in_box(rx, ry, [0.20, 0.69, 0.91, 0.89]),
        };
        let over_girl = over_head || over_body || over_legs;
        return (over_girl || over_tail || over_desk, over_girl);
    }

    // Chibi catgirl head/hood centered at her actual screen position (ry ~ 0.36..0.58)
    let girl_cx = match layout {
        "108" => 0.53,
        "98" => 0.54,
        _ => 0.55,
    };
    let over_head = in_ellipse(rx, ry, [girl_cx, 0.47, 0.13, 0.11]);
    let over_body = in_ellipse(rx, ry, [girl_cx, 0.63, 0.16, 0.11]);
    let over_boots = in_box(rx, ry, [girl_cx - 0.09, 0.78, girl_cx + 0.09, 0.92]);
    let over_hair_l = in_capsule(rx, ry, [girl_cx - 0.10, 0.50, 0.14, 0.74, 0.065]);
    let over_hair_r = in_capsule(rx, ry, [girl_cx + 0.10, 0.50, 0.86, 0.62, 0.065]);
    let over_desk = match layout {
        "108" => in_box(rx, ry, [0.08, 0.65, 0.94, 0.90]),
        "98" => in_box(rx, ry, [0.10, 0.65, 0.94, 0.89]),
        _ => in_box(rx, ry, [0.12, 0.65, 0.92, 0.89]),
    };

    let over_girl = over_head || over_body || over_boots;
    (over_girl || over_hair_l || over_hair_r || over_desk, over_girl)
}

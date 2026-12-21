//! Pure-Rust Windows taskbar overlay icon renderer for numeric unread badges.
//!
//! Renders an anti-aliased 32x32 RGBA badge (`1`..`99`, `99+`) for
//! `Window::set_overlay_icon` (`ITaskbarList3::SetOverlayIcon`) without
//! introducing external font or image crate dependencies.

/// Size (width and height in pixels) of the generated RGBA overlay icon.
/// 32x32 gives crisp scaling across 100%–200% Windows taskbar DPI settings.
pub(crate) const BADGE_ICON_SIZE: u32 = 32;

/// Counts above this cap render as `"99+"`.
pub(crate) const MAX_BADGE_DISPLAY_COUNT: u64 = 99;

const SUPERSAMPLE: usize = 4;

// Vivid notification red (#EF4444) with a darker crimson outer rim (#991B1B)
// so the badge stays crisp against both light and dark Windows taskbars.
const FILL_RGB: [f32; 3] = [239.0, 68.0, 68.0];
const BORDER_RGB: [f32; 3] = [153.0, 27.0, 27.0];
const GLYPH_RGB: [f32; 3] = [255.0, 255.0, 255.0];

/// Formats an unread count for the taskbar badge, returning `None` when cleared.
pub(crate) fn format_badge_label(count: u64) -> Option<String> {
    if count == 0 {
        None
    } else if count > MAX_BADGE_DISPLAY_COUNT {
        Some("99+".to_owned())
    } else {
        Some(count.to_string())
    }
}

/// Renders a 32x32 RGBA taskbar overlay badge for `count`, or `None` for `0`.
pub(crate) fn render_badge_rgba(count: u64) -> Option<Vec<u8>> {
    let label = format_badge_label(count)?;
    let chars: Vec<char> = label.chars().collect();
    let is_pill = chars.len() >= 3;

    let size = BADGE_ICON_SIZE as usize;
    let mut rgba = vec![0u8; size * size * 4];
    let inv_ss = 1.0 / (SUPERSAMPLE as f32);
    let sample_weight = 1.0 / ((SUPERSAMPLE * SUPERSAMPLE) as f32);

    // Precompute glyph boxes (x0, y0, width, height, stroke_radius) in 32x32 icon space.
    let glyphs = layout_glyphs(&chars);

    for py in 0..size {
        for px in 0..size {
            let mut acc_r = 0.0f32;
            let mut acc_g = 0.0f32;
            let mut acc_b = 0.0f32;
            let mut acc_a = 0.0f32;

            for sy in 0..SUPERSAMPLE {
                let y = py as f32 + (sy as f32 + 0.5) * inv_ss;
                for sx in 0..SUPERSAMPLE {
                    let x = px as f32 + (sx as f32 + 0.5) * inv_ss;
                    let bg_dist = background_sdf(x, y, is_pill);
                    if bg_dist > 0.0 {
                        continue;
                    }
                    let is_glyph = glyphs.iter().any(|g| g.contains(x, y));
                    let color = if is_glyph {
                        GLYPH_RGB
                    } else if bg_dist > -1.2 {
                        BORDER_RGB
                    } else {
                        FILL_RGB
                    };
                    acc_r += color[0] * sample_weight;
                    acc_g += color[1] * sample_weight;
                    acc_b += color[2] * sample_weight;
                    acc_a += sample_weight;
                }
            }

            let idx = (py * size + px) * 4;
            if acc_a > 0.0 {
                // Convert premultiplied accumulator back to straight RGBA for Tauri/Windows HICON.
                let inv_a = 1.0 / acc_a;
                rgba[idx] = (acc_r * inv_a).round().clamp(0.0, 255.0) as u8;
                rgba[idx + 1] = (acc_g * inv_a).round().clamp(0.0, 255.0) as u8;
                rgba[idx + 2] = (acc_b * inv_a).round().clamp(0.0, 255.0) as u8;
                rgba[idx + 3] = (acc_a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }

    Some(rgba)
}

/// Formats the tray icon tooltip so hidden-to-tray Windows users also see the unread count.
pub(crate) fn format_tray_tooltip(count: u64) -> String {
    match format_badge_label(count) {
        Some(label) => format!("CodexHost ({label})"),
        None => "CodexHost".to_owned(),
    }
}

/// Composites the numeric badge onto the bottom-right corner of a tray icon's RGBA buffer.
/// Returns `None` when `count == 0` or the base buffer dimensions are invalid.
pub(crate) fn render_badged_tray_icon_rgba(
    base_rgba: &[u8],
    base_w: u32,
    base_h: u32,
    count: u64,
) -> Option<Vec<u8>> {
    let badge = render_badge_rgba(count)?;
    let expected = (base_w as usize)
        .checked_mul(base_h as usize)?
        .checked_mul(4)?;
    if base_w == 0 || base_h == 0 || base_rgba.len() != expected {
        return None;
    }

    let mut out = base_rgba.to_vec();
    let badge_w = ((base_w as f32) * 0.66).round().clamp(1.0, base_w as f32) as u32;
    let badge_h = ((base_h as f32) * 0.66).round().clamp(1.0, base_h as f32) as u32;
    let off_x = base_w - badge_w;
    let off_y = base_h - badge_h;
    let src_size = BADGE_ICON_SIZE as usize;

    for dy in 0..badge_h {
        let sy0 = ((dy as f32) * (src_size as f32) / (badge_h as f32)) as usize;
        let sy1 = ((((dy + 1) as f32) * (src_size as f32) / (badge_h as f32)).ceil() as usize)
            .clamp(sy0 + 1, src_size);
        for dx in 0..badge_w {
            let sx0 = ((dx as f32) * (src_size as f32) / (badge_w as f32)) as usize;
            let sx1 = ((((dx + 1) as f32) * (src_size as f32) / (badge_w as f32)).ceil() as usize)
                .clamp(sx0 + 1, src_size);

            let mut acc_r = 0.0f32;
            let mut acc_g = 0.0f32;
            let mut acc_b = 0.0f32;
            let mut acc_a = 0.0f32;
            let mut samples = 0.0f32;
            for sy in sy0..sy1 {
                for sx in sx0..sx1 {
                    let sidx = (sy * src_size + sx) * 4;
                    let sa = badge[sidx + 3] as f32 / 255.0;
                    acc_r += (badge[sidx] as f32) * sa;
                    acc_g += (badge[sidx + 1] as f32) * sa;
                    acc_b += (badge[sidx + 2] as f32) * sa;
                    acc_a += sa;
                    samples += 1.0;
                }
            }
            if samples == 0.0 || acc_a <= 0.0 {
                continue;
            }
            let src_a = (acc_a / samples).clamp(0.0, 1.0);
            let src_r = acc_r / acc_a;
            let src_g = acc_g / acc_a;
            let src_b = acc_b / acc_a;

            let didx = (((off_y + dy) * base_w + (off_x + dx)) as usize) * 4;
            let dst_a = out[didx + 3] as f32 / 255.0;
            let out_a = src_a + dst_a * (1.0 - src_a);
            if out_a <= 0.0 {
                continue;
            }
            let inv_out_a = 1.0 / out_a;
            out[didx] = ((src_r * src_a + (out[didx] as f32) * dst_a * (1.0 - src_a)) * inv_out_a)
                .round()
                .clamp(0.0, 255.0) as u8;
            out[didx + 1] = ((src_g * src_a + (out[didx + 1] as f32) * dst_a * (1.0 - src_a))
                * inv_out_a)
                .round()
                .clamp(0.0, 255.0) as u8;
            out[didx + 2] = ((src_b * src_a + (out[didx + 2] as f32) * dst_a * (1.0 - src_a))
                * inv_out_a)
                .round()
                .clamp(0.0, 255.0) as u8;
            out[didx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }

    Some(out)
}

#[cfg(target_os = "windows")]
pub(crate) fn render_overlay_icon(count: u64) -> Option<tauri::image::Image<'static>> {
    let rgba = render_badge_rgba(count)?;
    Some(tauri::image::Image::new_owned(
        rgba,
        BADGE_ICON_SIZE,
        BADGE_ICON_SIZE,
    ))
}

#[cfg(target_os = "windows")]
pub(crate) fn apply_tray_badge(app: &tauri::AppHandle, count: u64) -> bool {
    let Some(tray) = app.tray_by_id("codexhost") else {
        return false;
    };
    let Ok(base) = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")) else {
        return false;
    };
    let icon = if count == 0 {
        base.to_owned()
    } else if let Some(rgba) =
        render_badged_tray_icon_rgba(base.rgba(), base.width(), base.height(), count)
    {
        tauri::image::Image::new_owned(rgba, base.width(), base.height())
    } else {
        base.to_owned()
    };
    let icon_ok = tray.set_icon(Some(icon)).is_ok();
    let _ = tray.set_tooltip(Some(format_tray_tooltip(count)));
    icon_ok
}

fn background_sdf(x: f32, y: f32, is_pill: bool) -> f32 {
    let cx = 16.0f32;
    let cy = 16.0f32;
    if is_pill {
        sd_rounded_box(x - cx, y - cy, 15.5, 13.0, 12.5)
    } else {
        let dx = x - cx;
        let dy = y - cy;
        (dx * dx + dy * dy).sqrt() - 15.4
    }
}

struct GlyphBox {
    ch: char,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    stroke: f32,
}

impl GlyphBox {
    fn contains(&self, px: f32, py: f32) -> bool {
        let pad = self.stroke + 0.5;
        if px < self.x - pad
            || px > self.x + self.w + pad
            || py < self.y - pad
            || py > self.y + self.h + pad
        {
            return false;
        }
        let u = (px - self.x) / self.w;
        let v = (py - self.y) / self.h;
        glyph_sdf(self.ch, u, v, self.w, self.h) <= self.stroke
    }
}

fn layout_glyphs(chars: &[char]) -> Vec<GlyphBox> {
    match chars.len() {
        1 => {
            let w = 11.2;
            let h = 16.2;
            vec![GlyphBox {
                ch: chars[0],
                x: 16.0 - w * 0.5,
                y: 16.0 - h * 0.5,
                w,
                h,
                stroke: 1.75,
            }]
        }
        2 => {
            let w = 8.4;
            let h = 13.4;
            let gap = 3.2;
            let total_w = w * 2.0 + gap;
            let start_x = 16.0 - total_w * 0.5;
            let y = 16.0 - h * 0.5;
            vec![
                GlyphBox {
                    ch: chars[0],
                    x: start_x,
                    y,
                    w,
                    h,
                    stroke: 1.45,
                },
                GlyphBox {
                    ch: chars[1],
                    x: start_x + w + gap,
                    y,
                    w,
                    h,
                    stroke: 1.45,
                },
            ]
        }
        _ => {
            // "99+" layout inside the 31x26 rounded pill.
            let digit_w = 6.2;
            let digit_h = 11.0;
            let plus_w = 5.6;
            let plus_h = 5.6;
            let gap1 = 2.4;
            let gap2 = 1.8;
            let total_w = digit_w + gap1 + digit_w + gap2 + plus_w;
            let start_x = 16.0 - total_w * 0.5;
            let digit_y = 16.0 - digit_h * 0.5;
            let plus_y = 16.0 - plus_h * 0.5;
            vec![
                GlyphBox {
                    ch: chars[0],
                    x: start_x,
                    y: digit_y,
                    w: digit_w,
                    h: digit_h,
                    stroke: 1.2,
                },
                GlyphBox {
                    ch: chars[1],
                    x: start_x + digit_w + gap1,
                    y: digit_y,
                    w: digit_w,
                    h: digit_h,
                    stroke: 1.2,
                },
                GlyphBox {
                    ch: chars[2],
                    x: start_x + digit_w * 2.0 + gap1 + gap2,
                    y: plus_y,
                    w: plus_w,
                    h: plus_h,
                    stroke: 1.1,
                },
            ]
        }
    }
}

/// Evaluates the Euclidean distance (in 32x32 icon pixels) from `(u, v)` in normalized
/// glyph coordinates `[0..1] x [0..1]` to the stroke centerline of `ch`.
fn glyph_sdf(ch: char, u: f32, v: f32, w: f32, h: f32) -> f32 {
    let seg = |x1: f32, y1: f32, x2: f32, y2: f32| -> f32 {
        sd_segment(u * w, v * h, x1 * w, y1 * h, x2 * w, y2 * h)
    };
    let polyline = |pts: &[(f32, f32)]| -> f32 {
        let mut best = f32::INFINITY;
        for pair in pts.windows(2) {
            best = best.min(seg(pair[0].0, pair[0].1, pair[1].0, pair[1].1));
        }
        best
    };

    match ch {
        '0' => sd_rounded_box(
            (u - 0.5) * w,
            (v - 0.5) * h,
            0.46 * w,
            0.48 * h,
            0.38 * w.min(h),
        )
        .abs(),
        '1' => seg(0.54, 0.04, 0.54, 0.96)
            .min(seg(0.20, 0.24, 0.54, 0.04))
            .min(seg(0.20, 0.96, 0.86, 0.96)),
        '2' => polyline(&[
            (0.10, 0.24),
            (0.24, 0.06),
            (0.54, 0.04),
            (0.82, 0.14),
            (0.90, 0.30),
            (0.84, 0.44),
            (0.10, 0.96),
            (0.92, 0.96),
        ]),
        '3' => polyline(&[
            (0.14, 0.18),
            (0.36, 0.04),
            (0.72, 0.06),
            (0.88, 0.20),
            (0.86, 0.36),
            (0.66, 0.48),
            (0.42, 0.48),
        ])
        .min(polyline(&[
            (0.66, 0.48),
            (0.90, 0.60),
            (0.90, 0.80),
            (0.70, 0.96),
            (0.34, 0.96),
            (0.12, 0.82),
        ])),
        '4' => seg(0.72, 0.04, 0.06, 0.66)
            .min(seg(0.06, 0.66, 0.94, 0.66))
            .min(seg(0.72, 0.04, 0.72, 0.96)),
        '5' => polyline(&[
            (0.86, 0.04),
            (0.16, 0.04),
            (0.12, 0.46),
            (0.42, 0.38),
            (0.74, 0.42),
            (0.90, 0.58),
            (0.90, 0.78),
            (0.70, 0.96),
            (0.32, 0.96),
            (0.12, 0.82),
        ]),
        '6' => glyph_six_sdf(u, v, w, h),
        '7' => seg(0.10, 0.04, 0.92, 0.04).min(seg(0.92, 0.04, 0.36, 0.96)),
        '8' => {
            let top = sd_rounded_box(
                (u - 0.5) * w,
                (v - 0.27) * h,
                0.38 * w,
                0.23 * h,
                0.21 * w.min(h),
            )
            .abs();
            let bottom = sd_rounded_box(
                (u - 0.5) * w,
                (v - 0.72) * h,
                0.44 * w,
                0.24 * h,
                0.23 * w.min(h),
            )
            .abs();
            top.min(bottom)
        }
        '9' => glyph_six_sdf(1.0 - u, 1.0 - v, w, h),
        '+' => seg(0.06, 0.50, 0.94, 0.50).min(seg(0.50, 0.06, 0.50, 0.94)),
        _ => f32::INFINITY,
    }
}

fn glyph_six_sdf(u: f32, v: f32, w: f32, h: f32) -> f32 {
    let seg = |x1: f32, y1: f32, x2: f32, y2: f32| -> f32 {
        sd_segment(u * w, v * h, x1 * w, y1 * h, x2 * w, y2 * h)
    };
    let polyline = |pts: &[(f32, f32)]| -> f32 {
        let mut best = f32::INFINITY;
        for pair in pts.windows(2) {
            best = best.min(seg(pair[0].0, pair[0].1, pair[1].0, pair[1].1));
        }
        best
    };
    let stem = polyline(&[
        (0.80, 0.14),
        (0.58, 0.04),
        (0.32, 0.08),
        (0.12, 0.28),
        (0.08, 0.68),
    ]);
    let bowl = sd_rounded_box(
        (u - 0.50) * w,
        (v - 0.70) * h,
        0.42 * w,
        0.26 * h,
        0.24 * w.min(h),
    )
    .abs();
    stem.min(bowl)
}

fn sd_rounded_box(px: f32, py: f32, bx: f32, by: f32, radius: f32) -> f32 {
    let r = radius.min(bx).min(by);
    let qx = px.abs() - (bx - r);
    let qy = py.abs() - (by - r);
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let inside = qx.max(qy).min(0.0);
    outside + inside - r
}

fn sd_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let pax = px - ax;
    let pay = py - ay;
    let bax = bx - ax;
    let bay = by - ay;
    let denom = bax * bax + bay * bay;
    let t = if denom > 0.0 {
        ((pax * bax + pay * bay) / denom).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let dx = pax - bax * t;
    let dy = pay - bay * t;
    (dx * dx + dy * dy).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_badge_labels_with_99_plus_cap() {
        assert_eq!(format_badge_label(0), None);
        assert_eq!(format_badge_label(1).as_deref(), Some("1"));
        assert_eq!(format_badge_label(9).as_deref(), Some("9"));
        assert_eq!(format_badge_label(10).as_deref(), Some("10"));
        assert_eq!(format_badge_label(99).as_deref(), Some("99"));
        assert_eq!(format_badge_label(100).as_deref(), Some("99+"));
        assert_eq!(format_badge_label(u64::MAX).as_deref(), Some("99+"));
    }

    #[test]
    fn renders_crisp_rgba_overlay_badges_for_single_double_and_capped_counts() {
        assert!(render_badge_rgba(0).is_none());

        let expected_len = (BADGE_ICON_SIZE * BADGE_ICON_SIZE * 4) as usize;
        let one = render_badge_rgba(1).expect("badge for 1");
        let two = render_badge_rgba(2).expect("badge for 2");
        let forty_two = render_badge_rgba(42).expect("badge for 42");
        let ninety_nine = render_badge_rgba(99).expect("badge for 99");
        let hundred = render_badge_rgba(100).expect("badge for 100");
        let capped_max = render_badge_rgba(999).expect("badge for 999");

        for rgba in [&one, &two, &forty_two, &ninety_nine, &hundred] {
            assert_eq!(rgba.len(), expected_len);
            // Outer corner (0, 0) stays fully transparent outside the circle/pill.
            assert_eq!(rgba[3], 0);
            // Contains both opaque red badge pixels and bright white glyph pixels.
            let has_red = rgba
                .chunks_exact(4)
                .any(|p| p[3] == 255 && p[0] > 200 && p[1] < 100 && p[2] < 100);
            let has_white = rgba
                .chunks_exact(4)
                .any(|p| p[3] == 255 && p[0] > 240 && p[1] > 240 && p[2] > 240);
            assert!(has_red, "badge must render opaque red fill");
            assert!(has_white, "badge must render crisp white digits");
        }

        assert_ne!(one, two);
        assert_ne!(one, forty_two);
        assert_ne!(forty_two, ninety_nine);
        assert_ne!(ninety_nine, hundred);
        assert_eq!(hundred, capped_max);
    }

    #[test]
    fn renders_distinct_glyphs_for_all_digits() {
        let rendered: Vec<Vec<u8>> = (1..=10)
            .map(|n| render_badge_rgba(n).expect("badge"))
            .collect();
        for i in 0..rendered.len() {
            for j in (i + 1)..rendered.len() {
                assert_ne!(
                    rendered[i],
                    rendered[j],
                    "digits {} and {} must render distinctly",
                    i + 1,
                    j + 1
                );
            }
        }
    }

    #[test]
    fn formats_tray_tooltip_and_composites_badged_tray_icon() {
        assert_eq!(format_tray_tooltip(0), "CodexHost");
        assert_eq!(format_tray_tooltip(5), "CodexHost (5)");
        assert_eq!(format_tray_tooltip(120), "CodexHost (99+)");

        let mut base = vec![0u8; 32 * 32 * 4];
        // Mark top-left pixel blue so we verify the base icon stays intact outside the badge.
        base[0] = 20;
        base[1] = 40;
        base[2] = 220;
        base[3] = 255;

        assert!(render_badged_tray_icon_rgba(&base, 32, 32, 0).is_none());
        let badged = render_badged_tray_icon_rgba(&base, 32, 32, 7).expect("badged tray icon");
        assert_eq!(&badged[0..4], &[20, 40, 220, 255]);
        let has_red_in_corner = badged
            .chunks_exact(4)
            .enumerate()
            .any(|(idx, p)| (idx % 32) >= 12 && (idx / 32) >= 12 && p[3] > 200 && p[0] > 200);
        assert!(
            has_red_in_corner,
            "badged tray icon must draw visible red badge in bottom-right corner"
        );
    }
}

// Full GroundPlaneVIO frame pipeline for 160×120 camera frames:
// RGBA→grayscale, gyro-predicted forward/backward Lucas-Kanade (KLT),
// ground-plane ray unprojection, median/MAD consensus, Shi-Tomasi seeding,
// and rotation-residual calibration.
#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[inline]
fn sqrt_f64(x: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    let mut y = f64::from_bits((x.to_bits() >> 1) + (0x3ff0_0000_0000_0000 >> 1));
    for _ in 0..6 {
        y = 0.5 * (y + x / y);
    }
    y
}

const WIDTH: usize = 160;
const HEIGHT: usize = 120;
const PIXELS: usize = WIDTH * HEIGHT;
const MAX_FEATURES: usize = 32;
const MIN_FEATURES: usize = 14;
const MAX_CANDIDATES: usize = 20 * 37; // y = 33..113 step 4, x = 7..153 step 4

type Image = [f32; PIXELS];

// Each tracker owns its own single-threaded Wasm instance. JS writes RGBA and
// reads results directly from fixed static buffers (no heap allocations).
#[no_mangle]
pub static mut RGBA: [u8; PIXELS * 4] = [0; PIXELS * 4];
#[no_mangle]
pub static mut FRAMES: [Image; 2] = [[0.0; PIXELS]; 2];
// Active features packed as [x, y, age] × MAX_FEATURES.
#[no_mangle]
pub static mut FEATURES: [f64; MAX_FEATURES * 3] = [0.0; MAX_FEATURES * 3];
// Tracked feature pairs [fx, fy, nx, ny] × MAX_FEATURES for calibration.
#[no_mangle]
pub static mut PAIRS: [f64; MAX_FEATURES * 4] = [0.0; MAX_FEATURES * 4];
// Shared scalar output buffer:
//   track_pair: [nx, ny]
//   step_frame: [step_east, step_north, inliers, locked_now, feature_count, pair_count]
#[no_mangle]
pub static mut RESULT: [f64; 8] = [0.0; 8];

#[derive(Copy, Clone)]
struct Candidate {
    x: u16,
    y: u16,
    order: u16,
    score: f64,
}

static mut SEED_CANDS: [Candidate; MAX_CANDIDATES] = [Candidate {
    x: 0,
    y: 0,
    order: 0,
    score: 0.0,
}; MAX_CANDIDATES];

#[derive(Copy, Clone)]
struct Quat {
    x: f64,
    y: f64,
    z: f64,
    w: f64,
}

#[derive(Copy, Clone)]
struct Feature {
    x: f64,
    y: f64,
    age: f64,
}

#[inline]
fn q_conj(q: Quat) -> Quat {
    Quat {
        x: -q.x,
        y: -q.y,
        z: -q.z,
        w: q.w,
    }
}

#[inline]
fn q_mul(a: Quat, b: Quat) -> Quat {
    Quat {
        x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
        y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
        z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
        w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    }
}

#[inline]
fn q_rot(q: Quat, vx: f64, vy: f64, vz: f64) -> (f64, f64, f64) {
    let tx = 2.0 * (q.y * vz - q.z * vy);
    let ty = 2.0 * (q.z * vx - q.x * vz);
    let tz = 2.0 * (q.x * vy - q.y * vx);
    (
        vx + q.w * tx + (q.y * tz - q.z * ty),
        vy + q.w * ty + (q.z * tx - q.x * tz),
        vz + q.w * tz + (q.x * ty - q.y * tx),
    )
}

#[inline]
fn predict_rotated_pixel(
    x: f64,
    y: f64,
    q_rel: Quat,
    tan_half_h: f64,
    tan_half_v: f64,
) -> Option<(f64, f64)> {
    let ndc_x = (x / WIDTH as f64) * 2.0 - 1.0;
    let ndc_y = 1.0 - (y / HEIGHT as f64) * 2.0;
    let (vx, vy, vz) = q_rot(q_rel, ndc_x * tan_half_h, ndc_y * tan_half_v, -1.0);
    if vz >= -0.05 {
        return None;
    }
    let nx = vx / -vz / tan_half_h;
    let ny = vy / -vz / tan_half_v;
    Some(((nx * 0.5 + 0.5) * WIDTH as f64, (0.5 - ny * 0.5) * HEIGHT as f64))
}

#[inline]
fn unproject_to_ground(
    x: f64,
    y: f64,
    quat: Quat,
    eye_height: f64,
    tan_half_h: f64,
    tan_half_v: f64,
) -> Option<(f64, f64)> {
    let ndc_x = (x / WIDTH as f64) * 2.0 - 1.0;
    let ndc_y = 1.0 - (y / HEIGHT as f64) * 2.0;
    let (dx, dy, dz) = q_rot(quat, ndc_x * tan_half_h, ndc_y * tan_half_v, -1.0);
    if dy > -0.14 {
        return None;
    }
    let t = eye_height / -dy;
    if t > 16.0 || t < 0.35 {
        return None;
    }
    Some((dx * t, -dz * t))
}

#[inline]
fn inside(x: f64, y: f64) -> bool {
    x >= 5.0 && x < (WIDTH - 5) as f64 && y >= 5.0 && y < (HEIGHT - 5) as f64
}

// All pixels in a patch share the same fractional displacement (fx, fy),
// so separable horizontal-then-vertical lerp reads each row once instead of twice.
#[inline]
fn samples<const N: usize>(image: &Image, x: f64, y: f64) -> [[f64; N]; N] {
    let x0 = x as usize;
    let y0 = y as usize;
    let fx = x - x0 as f64;
    let fy = y - y0 as f64;
    let start = (y0 - N / 2) * WIDTH + x0 - N / 2;
    let mut patch = [[0.0; N]; N];
    let mut prev_row = [0.0; N];
    let first = &image[start..start + N + 1];
    for j in 0..N {
        let a = first[j] as f64;
        prev_row[j] = a + (first[j + 1] as f64 - a) * fx;
    }
    for (row, line) in patch.iter_mut().enumerate() {
        let i = start + (row + 1) * WIDTH;
        let next = &image[i..i + N + 1];
        for j in 0..N {
            let c = next[j] as f64;
            let bot = c + (next[j + 1] as f64 - c) * fx;
            let top = prev_row[j];
            line[j] = top + (bot - top) * fy;
            prev_row[j] = bot;
        }
    }
    patch
}

fn track(a: &Image, b: &Image, px: f64, py: f64, gx: f64, gy: f64) -> Option<(f64, f64)> {
    if !inside(px, py) {
        return None;
    }
    // The extra one-pixel border supplies both central differences. Match
    // the JS Float32 template/gradient storage and double-precision sums.
    let patch = samples::<9>(a, px, py);
    let mut template = [[(0.0f32, 0.0f32, 0.0f32); 7]; 7];
    let (mut gxx, mut gxy, mut gyy) = (0.0, 0.0, 0.0);
    for y in 0..7 {
        for x in 0..7 {
            let ix = (patch[y + 1][x + 2] - patch[y + 1][x]) * 0.5;
            let iy = (patch[y + 2][x + 1] - patch[y][x + 1]) * 0.5;
            template[y][x] = (patch[y + 1][x + 1] as f32, ix as f32, iy as f32);
            gxx += ix * ix;
            gxy += ix * iy;
            gyy += iy * iy;
        }
    }
    let det = gxx * gyy - gxy * gxy;
    if det < 800.0 {
        return None;
    }

    let (mut cx, mut cy) = (gx, gy);
    let mut err_sq = 0.0;
    for _ in 0..4 {
        if !inside(cx, cy) {
            return None;
        }
        let current = samples::<7>(b, cx, cy);
        let (mut bx, mut by) = (0.0, 0.0);
        err_sq = 0.0;
        for y in 0..7 {
            for x in 0..7 {
                let (v, ix, iy) = template[y][x];
                let diff = current[y][x] - v as f64;
                err_sq += diff * diff;
                bx += ix as f64 * diff;
                by += iy as f64 * diff;
            }
        }
        let dx = -(gyy * bx - gxy * by) / det;
        let dy = -(gxx * by - gxy * bx) / det;
        if !dx.is_finite() || !dy.is_finite() {
            return None;
        }
        cx += dx;
        cy += dy;
        if dx * dx + dy * dy < 0.0025 {
            break;
        }
    }
    let dx = cx - gx;
    let dy = cy - gy;
    if err_sq <= 49.0 * 26.0 * 26.0 && dx * dx + dy * dy <= 100.0 {
        Some((cx, cy))
    } else {
        None
    }
}

#[inline]
fn track_pair_inner(a: &Image, b: &Image, x: f64, y: f64, gx: f64, gy: f64) -> Option<(f64, f64)> {
    let (nx, ny) = track(a, b, x, y, gx, gy)?;
    let (bx, by) = track(b, a, nx, ny, x, y)?;
    if (bx - x) * (bx - x) + (by - y) * (by - y) > 0.9 * 0.9 {
        return None;
    }
    Some((nx, ny))
}

#[inline]
fn convert_rgba_to_gray(rgba: &[u8; PIXELS * 4], dst: &mut Image) {
    // 4-pixel unrolled loop using f32 weights; matches JS Float32Array within 1 ULP.
    for (out, chunk) in dst.chunks_exact_mut(4).zip(rgba.chunks_exact(16)) {
        out[0] = chunk[0] as f32 * 0.299 + chunk[1] as f32 * 0.587 + chunk[2] as f32 * 0.114;
        out[1] = chunk[4] as f32 * 0.299 + chunk[5] as f32 * 0.587 + chunk[6] as f32 * 0.114;
        out[2] = chunk[8] as f32 * 0.299 + chunk[9] as f32 * 0.587 + chunk[10] as f32 * 0.114;
        out[3] = chunk[12] as f32 * 0.299 + chunk[13] as f32 * 0.587 + chunk[14] as f32 * 0.114;
    }
}

#[inline]
fn median_in_place(buf: &mut [f64]) -> f64 {
    let n = buf.len();
    if n == 0 {
        return 0.0;
    }
    // Insertion sort is branch-friendly and avoids recursion/allocations for n <= 32.
    for i in 1..n {
        let key = buf[i];
        let mut j = i;
        while j > 0 && buf[j - 1] > key {
            buf[j] = buf[j - 1];
            j -= 1;
        }
        buf[j] = key;
    }
    let mid = n >> 1;
    if (n & 1) != 0 {
        buf[mid]
    } else {
        (buf[mid - 1] + buf[mid]) * 0.5
    }
}

fn seed_features_inner(
    gray: &Image,
    features: &mut [Feature; MAX_FEATURES],
    count: &mut usize,
) {
    let cands = unsafe { &mut *(&raw mut SEED_CANDS) };
    let mut cand_count = 0usize;
    let y_start = (HEIGHT * 28) / 100; // Math.floor(120 * 0.28) = 33
    let y_end = HEIGHT - 7;
    let x_start = 7;
    let x_end = WIDTH - 7;

    let mut y = y_start;
    while y < y_end {
        let mut x = x_start;
        while x < x_end {
            let mut sxx = 0.0;
            let mut sxy = 0.0;
            let mut syy = 0.0;
            for dy in -1isize..=1 {
                let r = (y as isize + dy) as usize * WIDTH;
                for dx in -1isize..=1 {
                    let idx = (r as isize + x as isize + dx) as usize;
                    let ix = (gray[idx + 1] as f64 - gray[idx - 1] as f64) * 0.5;
                    let iy = (gray[idx + WIDTH] as f64 - gray[idx - WIDTH] as f64) * 0.5;
                    sxx += ix * ix;
                    sxy += ix * iy;
                    syy += iy * iy;
                }
            }
            let trace = sxx + syy;
            let det = sxx * syy - sxy * sxy;
            let disc_arg = trace * trace - 4.0 * det;
            let disc = if disc_arg > 0.0 { sqrt_f64(disc_arg) } else { 0.0 };
            let min_eig = 0.5 * (trace - disc);
            if min_eig > 260.0 && cand_count < MAX_CANDIDATES {
                cands[cand_count] = Candidate {
                    x: x as u16,
                    y: y as u16,
                    order: cand_count as u16,
                    score: min_eig,
                };
                cand_count += 1;
            }
            x += 4;
        }
        y += 4;
    }

    // Shellsort with Ciura gaps: tiny no_std footprint and deterministic tie-break
    // matching JS stable descending sort by score.
    const GAPS: [usize; 6] = [132, 57, 23, 10, 4, 1];
    for &gap in &GAPS {
        let mut i = gap;
        while i < cand_count {
            let tmp = cands[i];
            let mut j = i;
            while j >= gap {
                let prev = cands[j - gap];
                let prev_before = prev.score > tmp.score
                    || (prev.score == tmp.score && prev.order < tmp.order);
                if prev_before {
                    break;
                }
                cands[j] = prev;
                j -= gap;
            }
            cands[j] = tmp;
            i += 1;
        }
    }

    const MIN_DIST_SQ: f64 = 12.0 * 12.0;
    for c in &cands[..cand_count] {
        if *count >= MAX_FEATURES {
            break;
        }
        let cx = c.x as f64;
        let cy = c.y as f64;
        let mut too_close = false;
        for f in &features[..*count] {
            let dx = f.x - cx;
            let dy = f.y - cy;
            if dx * dx + dy * dy < MIN_DIST_SQ {
                too_close = true;
                break;
            }
        }
        if !too_close {
            features[*count] = Feature {
                x: cx,
                y: cy,
                age: 0.0,
            };
            *count += 1;
        }
    }
}

#[no_mangle]
pub extern "C" fn track_pair(prev: usize, x: f64, y: f64, gx: f64, gy: f64) -> bool {
    let frames = unsafe { &*(&raw const FRAMES) };
    let prev_idx = prev & 1;
    let Some((nx, ny)) = track_pair_inner(&frames[prev_idx], &frames[1 - prev_idx], x, y, gx, gy)
    else {
        return false;
    };
    unsafe {
        RESULT[0] = nx;
        RESULT[1] = ny;
    }
    true
}

#[no_mangle]
pub extern "C" fn rgba_to_gray(dst: usize) {
    let rgba = unsafe { &*(&raw const RGBA) };
    let frames = unsafe { &mut *(&raw mut FRAMES) };
    convert_rgba_to_gray(rgba, &mut frames[dst & 1]);
}

#[no_mangle]
pub extern "C" fn seed_features(frame_idx: usize, current_count: usize) -> usize {
    let frames = unsafe { &*(&raw const FRAMES) };
    let feat_buf = unsafe { &mut *(&raw mut FEATURES) };
    let mut count = current_count.min(MAX_FEATURES);
    let mut features = [Feature {
        x: 0.0,
        y: 0.0,
        age: 0.0,
    }; MAX_FEATURES];
    for i in 0..count {
        features[i] = Feature {
            x: feat_buf[i * 3],
            y: feat_buf[i * 3 + 1],
            age: feat_buf[i * 3 + 2],
        };
    }
    seed_features_inner(&frames[frame_idx & 1], &mut features, &mut count);
    for i in 0..count {
        feat_buf[i * 3] = features[i].x;
        feat_buf[i * 3 + 1] = features[i].y;
        feat_buf[i * 3 + 2] = features[i].age;
    }
    count
}

#[no_mangle]
pub extern "C" fn step_frame(
    prev: usize,
    feature_count: usize,
    q_prev_x: f64,
    q_prev_y: f64,
    q_prev_z: f64,
    q_prev_w: f64,
    q_curr_x: f64,
    q_curr_y: f64,
    q_curr_z: f64,
    q_curr_w: f64,
    tan_half_h: f64,
    tan_half_v: f64,
    eye_height: f64,
    ang_speed_deg_per_sec: f64,
) -> bool {
    let prev_idx = prev & 1;
    let curr_idx = 1 - prev_idx;

    let rgba = unsafe { &*(&raw const RGBA) };
    let frames = unsafe { &mut *(&raw mut FRAMES) };
    convert_rgba_to_gray(rgba, &mut frames[curr_idx]);

    let a = &frames[prev_idx];
    let b = &frames[curr_idx];

    let q_prev = Quat {
        x: q_prev_x,
        y: q_prev_y,
        z: q_prev_z,
        w: q_prev_w,
    };
    let q_curr = Quat {
        x: q_curr_x,
        y: q_curr_y,
        z: q_curr_z,
        w: q_curr_w,
    };
    let q_rel = q_mul(q_conj(q_curr), q_prev);

    let in_count = feature_count.min(MAX_FEATURES);
    let feat_buf = unsafe { &mut *(&raw mut FEATURES) };
    let mut in_features = [Feature {
        x: 0.0,
        y: 0.0,
        age: 0.0,
    }; MAX_FEATURES];
    for i in 0..in_count {
        in_features[i] = Feature {
            x: feat_buf[i * 3],
            y: feat_buf[i * 3 + 1],
            age: feat_buf[i * 3 + 2],
        };
    }

    let mut next_features = [Feature {
        x: 0.0,
        y: 0.0,
        age: 0.0,
    }; MAX_FEATURES];
    let mut next_count = 0usize;
    let mut pairs = [[0.0f64; 4]; MAX_FEATURES];
    let mut pair_count = 0usize;
    let mut d_easts = [0.0f64; MAX_FEATURES];
    let mut d_norths = [0.0f64; MAX_FEATURES];
    let mut d_count = 0usize;

    for i in 0..in_count {
        let f = in_features[i];
        let Some((gx, gy)) = predict_rotated_pixel(f.x, f.y, q_rel, tan_half_h, tan_half_v) else {
            continue;
        };
        let Some((nx, ny)) = track_pair_inner(a, b, f.x, f.y, gx, gy) else {
            continue;
        };

        next_features[next_count] = Feature {
            x: nx,
            y: ny,
            age: f.age + 1.0,
        };
        next_count += 1;

        pairs[pair_count] = [f.x, f.y, nx, ny];
        pair_count += 1;

        let Some((pe, pn)) =
            unproject_to_ground(f.x, f.y, q_prev, eye_height, tan_half_h, tan_half_v)
        else {
            continue;
        };
        let Some((ce, cn)) =
            unproject_to_ground(nx, ny, q_curr, eye_height, tan_half_h, tan_half_v)
        else {
            continue;
        };

        let de = pe - ce;
        let dn = pn - cn;
        if de * de + dn * dn < 0.45 * 0.45 {
            d_easts[d_count] = de;
            d_norths[d_count] = dn;
            d_count += 1;
        }
    }

    if next_count < MIN_FEATURES {
        seed_features_inner(b, &mut next_features, &mut next_count);
    }

    let mut step_east = 0.0;
    let mut step_north = 0.0;
    let mut inliers = d_count;
    let mut locked_now = 0.0;

    if d_count >= 5 {
        let mut sorted_e = d_easts;
        let mut sorted_n = d_norths;
        let med_e = median_in_place(&mut sorted_e[..d_count]);
        let med_n = median_in_place(&mut sorted_n[..d_count]);

        let mut inlier_count = 0usize;
        let mut sum_e = 0.0;
        let mut sum_n = 0.0;
        for i in 0..d_count {
            let err_e = d_easts[i] - med_e;
            let err_n = d_norths[i] - med_n;
            if err_e * err_e + err_n * err_n < 0.085 * 0.085 {
                inlier_count += 1;
                sum_e += d_easts[i];
                sum_n += d_norths[i];
            }
        }

        inliers = inlier_count;
        if inlier_count >= 4 {
            let inv = 1.0 / inlier_count as f64;
            let se = sum_e * inv;
            let sn = sum_n * inv;
            let step_dist = sqrt_f64(se * se + sn * sn);

            let whip_gain = if ang_speed_deg_per_sec > 50.0 {
                0.0
            } else if ang_speed_deg_per_sec > 18.0 {
                1.0 - (ang_speed_deg_per_sec - 18.0) / 32.0
            } else {
                1.0
            };

            if step_dist > 0.0025 && step_dist < 0.32 && whip_gain > 0.0 {
                step_east = se * whip_gain;
                step_north = sn * whip_gain;
            }
            locked_now = 1.0;
        }
    }

    // Commit outputs atomically after all work succeeds.
    for i in 0..next_count {
        feat_buf[i * 3] = next_features[i].x;
        feat_buf[i * 3 + 1] = next_features[i].y;
        feat_buf[i * 3 + 2] = next_features[i].age;
    }
    let pairs_buf = unsafe { &mut *(&raw mut PAIRS) };
    for i in 0..pair_count {
        let base = i * 4;
        pairs_buf[base] = pairs[i][0];
        pairs_buf[base + 1] = pairs[i][1];
        pairs_buf[base + 2] = pairs[i][2];
        pairs_buf[base + 3] = pairs[i][3];
    }
    unsafe {
        RESULT[0] = step_east;
        RESULT[1] = step_north;
        RESULT[2] = inliers as f64;
        RESULT[3] = locked_now;
        RESULT[4] = next_count as f64;
        RESULT[5] = pair_count as f64;
    }
    true
}

#[no_mangle]
pub extern "C" fn rotation_residual(
    pair_count: usize,
    qx: f64,
    qy: f64,
    qz: f64,
    qw: f64,
    tan_half_h: f64,
    tan_half_v: f64,
) -> f64 {
    let n = pair_count.min(MAX_FEATURES);
    let pairs_buf = unsafe { &*(&raw const PAIRS) };
    let q_rel = Quat {
        x: qx,
        y: qy,
        z: qz,
        w: qw,
    };
    let mut errs = [0.0f64; MAX_FEATURES];
    let mut err_count = 0usize;
    for i in 0..n {
        let base = i * 4;
        let fx = pairs_buf[base];
        let fy = pairs_buf[base + 1];
        let nx = pairs_buf[base + 2];
        let ny = pairs_buf[base + 3];
        let Some((px, py)) = predict_rotated_pixel(fx, fy, q_rel, tan_half_h, tan_half_v) else {
            continue;
        };
        let dx = nx - px;
        let dy = ny - py;
        errs[err_count] = sqrt_f64(dx * dx + dy * dy);
        err_count += 1;
    }
    if err_count >= 6 {
        median_in_place(&mut errs[..err_count])
    } else {
        f64::INFINITY
    }
}

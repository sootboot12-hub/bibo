// bibo.run — Zero-dependency Rust -> WebAssembly Geo Engine
// 1. scan_terrarium_rgba: Fast Terrarium RGB elevation peak scanner with row-lat precompute,
//    bounding-box pruning, and 3x3 neighborhood spike/sea-level-wrap rejection.
// 2. route_bidir_astar: Zero-GC road graph builder + walking-weighted Bidirectional A*.

use std::cell::UnsafeCell;
use std::cmp::Ordering;
use std::collections::BinaryHeap;
use std::slice;

const DEG2RAD: f64 = std::f64::consts::PI / 180.0;
const RAD2DEG: f64 = 180.0 / std::f64::consts::PI;
const EARTH_RADIUS_M: f64 = 6_371_000.0;
const M_PER_DEG_LAT: f64 = 111_320.0;

struct SyncCell<T>(UnsafeCell<T>);
unsafe impl<T> Sync for SyncCell<T> {}

// Persistent output buffers for route_bidir_astar (single-threaded WASM linear memory)
static RESULT_COORDS: SyncCell<Vec<f64>> = SyncCell(UnsafeCell::new(Vec::new()));
static RESULT_META: SyncCell<[u32; 3]> = SyncCell(UnsafeCell::new([0; 3])); // [reached, visited_nodes, total_nodes]

// ---------------- Linear Memory Allocators for JS FFI ----------------

#[no_mangle]
pub extern "C" fn alloc_u8(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn free_u8(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[no_mangle]
pub extern "C" fn alloc_u32(len: usize) -> *mut u32 {
    let mut v = Vec::<u32>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn free_u32(ptr: *mut u32, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[no_mangle]
pub extern "C" fn alloc_f32(len: usize) -> *mut f32 {
    let mut v = Vec::<f32>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn free_f32(ptr: *mut f32, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[no_mangle]
pub extern "C" fn alloc_f64(len: usize) -> *mut f64 {
    let mut v = Vec::<f64>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn free_f64(ptr: *mut f64, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[no_mangle]
pub extern "C" fn result_coords_ptr() -> *const f64 {
    unsafe { (*RESULT_COORDS.0.get()).as_ptr() }
}

#[no_mangle]
pub extern "C" fn result_meta(idx: u32) -> u32 {
    unsafe {
        let meta = &*RESULT_META.0.get();
        if (idx as usize) < meta.len() {
            meta[idx as usize]
        } else {
            0
        }
    }
}

// ---------------- Geo Distance Helpers ----------------

#[inline(always)]
fn haversine_m(lng1: f64, lat1: f64, lng2: f64, lat2: f64) -> f64 {
    let d_lat = (lat2 - lat1) * DEG2RAD;
    let d_lng = (lng2 - lng1) * DEG2RAD;
    let sd_lat = (d_lat * 0.5).sin();
    let sd_lng = (d_lng * 0.5).sin();
    let s = sd_lat * sd_lat
        + (lat1 * DEG2RAD).cos() * (lat2 * DEG2RAD).cos() * sd_lng * sd_lng;
    let s_clamped = s.clamp(0.0, 1.0);
    2.0 * EARTH_RADIUS_M * s_clamped.sqrt().atan2((1.0 - s_clamped).sqrt())
}

#[inline(always)]
fn fast_dist_m(lng1: f64, lat1: f64, lng2: f64, lat2: f64, m_per_deg_lng: f64) -> f64 {
    let dx = (lng2 - lng1) * m_per_deg_lng;
    let dy = (lat2 - lat1) * M_PER_DEG_LAT;
    (dx * dx + dy * dy).sqrt()
}

// ---------------- 1. Terrarium Elevation Peak Scanner ----------------

#[no_mangle]
pub unsafe extern "C" fn scan_terrarium_rgba(
    rgba_ptr: *const u8,
    width: u32,
    height: u32,
    bpp: u32,
    tx: i32,
    ty: i32,
    z: u32,
    origin_lng: f64,
    origin_lat: f64,
    max_dist_m: f64,
    max_spike_jump_m: f32,
    min_support: u32,
    out_ptr: *mut f64,
) -> u32 {
    if rgba_ptr.is_null() || out_ptr.is_null() || width == 0 || height == 0 || bpp < 3 {
        return 0;
    }

    let w = width as usize;
    let h = height as usize;
    let stride = bpp as usize;
    let total_px = w * h;
    let rgba = slice::from_raw_parts(rgba_ptr, total_px * stride);

    // Decode RGB -> elevation meters (f32) in one tight linear scan
    let mut grid = vec![0.0f32; total_px];
    let mut p = 0usize;
    for i in 0..total_px {
        let r = rgba[p] as f32;
        let g = rgba[p + 1] as f32;
        let b = rgba[p + 2] as f32;
        grid[i] = r * 256.0 + g + b * (1.0 / 256.0) - 32768.0;
        p += stride;
    }

    let n = (1u64 << z) as f64;
    let inv_n = 1.0 / n;
    let tx_f = tx as f64;
    let ty_f = ty as f64;
    let inv_w = 1.0 / (w as f64);
    let inv_h = 1.0 / (h as f64);

    // Precompute latitude for each row once (256 ops instead of 65,536!)
    let mut row_lats = vec![0.0f64; h];
    for py in 0..h {
        let merc_y = std::f64::consts::PI * (1.0 - 2.0 * (ty_f + (py as f64 + 0.5) * inv_h) * inv_n);
        let e = merc_y.exp();
        row_lats[py] = RAD2DEG * (0.5 * (e - 1.0 / e)).atan();
    }

    // Precompute longitude for each column once
    let mut col_lngs = vec![0.0f64; w];
    for px in 0..w {
        col_lngs[px] = ((tx_f + (px as f64 + 0.5) * inv_w) * inv_n) * 360.0 - 180.0;
    }

    let cos_lat = (origin_lat * DEG2RAD).cos().max(0.15);
    let lat_tol = max_dist_m / 110_500.0 + 0.002;
    let lng_tol = (max_dist_m / (110_500.0 * cos_lat)) + 0.002;

    let mut found = false;
    let mut best_ele = f32::NEG_INFINITY;
    let mut best_lng = 0.0f64;
    let mut best_lat = 0.0f64;
    let mut best_dist = 0.0f64;

    for py in 0..h {
        let plat = row_lats[py];
        if (plat - origin_lat).abs() > lat_tol {
            continue;
        }
        let row_off = py * w;
        for px in 0..w {
            let ele = grid[row_off + px];
            if ele <= 1.0 || ele > 8900.0 || ele <= best_ele {
                continue;
            }
            let plng = col_lngs[px];
            if (plng - origin_lng).abs() > lng_tol {
                continue;
            }

            // 3x3 neighborhood consistency check
            let mut support = 0u32;
            let y0 = py.saturating_sub(1);
            let y1 = (py + 1).min(h - 1);
            let x0 = px.saturating_sub(1);
            let x1 = (px + 1).min(w - 1);
            for ny in y0..=y1 {
                let n_off = ny * w;
                for nx in x0..=x1 {
                    if nx == px && ny == py {
                        continue;
                    }
                    if ele - grid[n_off + nx] <= max_spike_jump_m {
                        support += 1;
                    }
                }
            }
            if support < min_support {
                continue;
            }

            let dist_m = haversine_m(origin_lng, origin_lat, plng, plat);
            if dist_m > max_dist_m {
                continue;
            }

            found = true;
            best_ele = ele;
            best_lng = plng;
            best_lat = plat;
            best_dist = dist_m;
        }
    }

    if !found {
        return 0;
    }

    let out = slice::from_raw_parts_mut(out_ptr, 4);
    out[0] = best_ele as f64;
    out[1] = best_lng;
    out[2] = best_lat;
    out[3] = best_dist;
    1
}

// ---------------- 2. Fast Open-Addressing u64 -> u32 Grid Map ----------------

struct GridMap {
    keys: Vec<u64>,
    vals: Vec<u32>,
    used: Vec<u8>,
    mask: usize,
    len: usize,
}

impl GridMap {
    fn with_capacity(expected: usize) -> Self {
        let cap = (expected * 2).next_power_of_two().max(1024);
        Self {
            keys: vec![0; cap],
            vals: vec![0; cap],
            used: vec![0; cap],
            mask: cap - 1,
            len: 0,
        }
    }

    #[inline(always)]
    fn hash(k: u64) -> usize {
        (k.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 32) as usize
    }

    fn grow(&mut self) {
        let new_cap = self.keys.len() * 2;
        let new_mask = new_cap - 1;
        let mut new_keys = vec![0u64; new_cap];
        let mut new_vals = vec![0u32; new_cap];
        let mut new_used = vec![0u8; new_cap];

        for i in 0..self.keys.len() {
            if self.used[i] != 0 {
                let k = self.keys[i];
                let mut idx = Self::hash(k) & new_mask;
                while new_used[idx] != 0 {
                    idx = (idx + 1) & new_mask;
                }
                new_used[idx] = 1;
                new_keys[idx] = k;
                new_vals[idx] = self.vals[i];
            }
        }

        self.keys = new_keys;
        self.vals = new_vals;
        self.used = new_used;
        self.mask = new_mask;
    }

    #[inline]
    fn get_or_insert(&mut self, key: u64, next_id: u32) -> (u32, bool) {
        if (self.len + 1) * 10 >= self.keys.len() * 7 {
            self.grow();
        }
        let mut idx = Self::hash(key) & self.mask;
        loop {
            if self.used[idx] == 0 {
                self.used[idx] = 1;
                self.keys[idx] = key;
                self.vals[idx] = next_id;
                self.len += 1;
                return (next_id, true);
            }
            if self.keys[idx] == key {
                return (self.vals[idx], false);
            }
            idx = (idx + 1) & self.mask;
        }
    }
}

// ---------------- 3. Walking-Weighted Bidirectional A* ----------------

#[derive(Copy, Clone)]
struct HeapItem {
    f: f64,
    node: u32,
}

impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.f.to_bits() == other.f.to_bits() && self.node == other.node
    }
}
impl Eq for HeapItem {}

impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    #[inline(always)]
    fn cmp(&self, other: &Self) -> Ordering {
        // Reverse order for min-heap
        other
            .f
            .partial_cmp(&self.f)
            .unwrap_or(Ordering::Equal)
            .then_with(|| other.node.cmp(&self.node))
    }
}

#[no_mangle]
pub unsafe extern "C" fn route_bidir_astar(
    pts_ptr: *const f64,
    total_pts: u32,
    line_offsets_ptr: *const u32,
    line_weights_ptr: *const f32,
    line_count: u32,
    snap_deg: f64,
    start_lng: f64,
    start_lat: f64,
    goal_lng: f64,
    goal_lat: f64,
    start_seed_radius_m: f64,
    max_expansions: u32,
) -> u32 {
    (*RESULT_COORDS.0.get()).clear();
    *RESULT_META.0.get() = [0, 0, 0];

    if pts_ptr.is_null()
        || line_offsets_ptr.is_null()
        || line_weights_ptr.is_null()
        || line_count == 0
        || total_pts < 2
        || snap_deg <= 0.0
    {
        return 0;
    }

    let pts = slice::from_raw_parts(pts_ptr, (total_pts as usize) * 2);
    let offsets = slice::from_raw_parts(line_offsets_ptr, (line_count as usize) + 1);
    let weights = slice::from_raw_parts(line_weights_ptr, line_count as usize);

    let mid_lat = (start_lat + goal_lat) * 0.5;
    let m_per_deg_lng = M_PER_DEG_LAT * (mid_lat * DEG2RAD).cos().max(0.15);
    let inv_snap = 1.0 / snap_deg;

    // Generous corridor bbox (covers detours up to ~2.5km around start/goal) to skip irrelevant tile corners
    let span_lng = (goal_lng - start_lng).abs();
    let span_lat = (goal_lat - start_lat).abs();
    let pad_deg = (span_lng.hypot(span_lat) * 0.55).clamp(0.018, 0.06);
    let min_lng = start_lng.min(goal_lng) - pad_deg;
    let max_lng = start_lng.max(goal_lng) + pad_deg;
    let min_lat = start_lat.min(goal_lat) - pad_deg;
    let max_lat = start_lat.max(goal_lat) + pad_deg;

    let cap_est = (total_pts as usize).min(32_768);
    let mut nodes: Vec<(f64, f64)> = Vec::with_capacity(cap_est);
    // Flat adjacency pool (zero per-node Vec heap allocations!)
    let mut head: Vec<u32> = Vec::with_capacity(cap_est);
    let mut edge_to: Vec<u32> = Vec::with_capacity(cap_est * 3);
    let mut edge_cost: Vec<f32> = Vec::with_capacity(cap_est * 3);
    let mut edge_next: Vec<u32> = Vec::with_capacity(cap_est * 3);
    let mut grid = GridMap::with_capacity(cap_est);

    #[inline(always)]
    fn pack_cell(lng: f64, lat: f64, inv_snap: f64) -> u64 {
        let gx = (lng * inv_snap).round() as i32 as u32 as u64;
        let gy = (lat * inv_snap).round() as i32 as u32 as u64;
        (gx << 32) | gy
    }

    #[inline(always)]
    fn get_node(
        lng: f64,
        lat: f64,
        inv_snap: f64,
        nodes: &mut Vec<(f64, f64)>,
        head: &mut Vec<u32>,
        grid: &mut GridMap,
    ) -> u32 {
        let key = pack_cell(lng, lat, inv_snap);
        let next_id = nodes.len() as u32;
        let (id, inserted) = grid.get_or_insert(key, next_id);
        if inserted {
            nodes.push((lng, lat));
            head.push(u32::MAX);
        }
        id
    }

    #[inline(always)]
    fn push_edge(
        u: usize,
        v: u32,
        cost: f32,
        head: &mut [u32],
        edge_to: &mut Vec<u32>,
        edge_cost: &mut Vec<f32>,
        edge_next: &mut Vec<u32>,
    ) {
        let mut e = head[u];
        while e != u32::MAX {
            let ei = e as usize;
            if edge_to[ei] == v {
                if cost < edge_cost[ei] {
                    edge_cost[ei] = cost;
                }
                return;
            }
            e = edge_next[ei];
        }
        let ei = edge_to.len() as u32;
        edge_to.push(v);
        edge_cost.push(cost);
        edge_next.push(head[u]);
        head[u] = ei;
    }

    // Build road graph with subdivided long segments & walking weights
    for li in 0..(line_count as usize) {
        let s_idx = offsets[li] as usize;
        let e_idx = offsets[li + 1] as usize;
        if e_idx <= s_idx + 1 || e_idx > total_pts as usize {
            continue;
        }
        let weight_mul = weights[li].max(0.5) as f64;
        let mut prev = u32::MAX;

        for pi in (s_idx + 1)..e_idx {
            let x0 = pts[(pi - 1) * 2];
            let y0 = pts[(pi - 1) * 2 + 1];
            let x1 = pts[pi * 2];
            let y1 = pts[pi * 2 + 1];

            // Skip segments entirely outside corridor bbox
            if (x0 < min_lng && x1 < min_lng)
                || (x0 > max_lng && x1 > max_lng)
                || (y0 < min_lat && y1 < min_lat)
                || (y0 > max_lat && y1 > max_lat)
            {
                prev = u32::MAX;
                continue;
            }

            if prev == u32::MAX {
                prev = get_node(x0, y0, inv_snap, &mut nodes, &mut head, &mut grid);
            }

            let seg_deg = (x1 - x0).hypot(y1 - y0);
            let steps = ((seg_deg * inv_snap).ceil() as usize).clamp(1, 48);
            let inv_steps = 1.0 / (steps as f64);

            for s in 1..=steps {
                let t = (s as f64) * inv_steps;
                let cur = get_node(
                    x0 + (x1 - x0) * t,
                    y0 + (y1 - y0) * t,
                    inv_snap,
                    &mut nodes,
                    &mut head,
                    &mut grid,
                );
                if cur != prev {
                    let (ax, ay) = nodes[prev as usize];
                    let (bx, by) = nodes[cur as usize];
                    let d = fast_dist_m(ax, ay, bx, by, m_per_deg_lng);
                    if d > 0.0 && d <= 5000.0 {
                        let cost = (d * weight_mul) as f32;
                        push_edge(
                            prev as usize,
                            cur,
                            cost,
                            &mut head,
                            &mut edge_to,
                            &mut edge_cost,
                            &mut edge_next,
                        );
                        push_edge(
                            cur as usize,
                            prev,
                            cost,
                            &mut head,
                            &mut edge_to,
                            &mut edge_cost,
                            &mut edge_next,
                        );
                    }
                    prev = cur;
                }
            }
        }
    }

    let n = nodes.len();
    if n < 2 {
        return 0;
    }

    // Seed start & goal neighborhoods
    let mut start_seeds: Vec<(u32, f64)> = Vec::new();
    let mut nearest_start_id = 0u32;
    let mut nearest_start_dist = f64::INFINITY;
    let mut nearest_goal_id = 0u32;
    let mut nearest_goal_dist = f64::INFINITY;

    for (i, &(nlng, nlat)) in nodes.iter().enumerate() {
        let ds = fast_dist_m(start_lng, start_lat, nlng, nlat, m_per_deg_lng);
        if ds < nearest_start_dist {
            nearest_start_dist = ds;
            nearest_start_id = i as u32;
        }
        if ds <= start_seed_radius_m {
            start_seeds.push((i as u32, ds));
        }
        let dg = fast_dist_m(goal_lng, goal_lat, nlng, nlat, m_per_deg_lng);
        if dg < nearest_goal_dist {
            nearest_goal_dist = dg;
            nearest_goal_id = i as u32;
        }
    }

    if start_seeds.is_empty() {
        start_seeds.push((nearest_start_id, nearest_start_dist));
    }

    let goal_seed_radius = (nearest_goal_dist + 40.0).max(75.0);
    let mut goal_seeds: Vec<(u32, f64)> = Vec::new();
    for (i, &(nlng, nlat)) in nodes.iter().enumerate() {
        let dg = fast_dist_m(goal_lng, goal_lat, nlng, nlat, m_per_deg_lng);
        if dg <= goal_seed_radius {
            goal_seeds.push((i as u32, dg));
        }
    }
    if goal_seeds.is_empty() {
        goal_seeds.push((nearest_goal_id, nearest_goal_dist));
    }

    // Bidirectional A* state
    let mut g_f = vec![f64::INFINITY; n];
    let mut g_b = vec![f64::INFINITY; n];
    let mut parent_f = vec![u32::MAX; n];
    let mut parent_b = vec![u32::MAX; n];
    let mut closed_f = vec![0u8; n];
    let mut closed_b = vec![0u8; n];
    let mut open_f: BinaryHeap<HeapItem> = BinaryHeap::new();
    let mut open_b: BinaryHeap<HeapItem> = BinaryHeap::new();

    const H_FACTOR: f64 = 0.90;

    for &(sid, ds) in &start_seeds {
        let idx = sid as usize;
        if ds < g_f[idx] {
            g_f[idx] = ds;
            let (nlng, nlat) = nodes[idx];
            let h = fast_dist_m(nlng, nlat, goal_lng, goal_lat, m_per_deg_lng) * H_FACTOR;
            open_f.push(HeapItem { f: ds + h, node: sid });
        }
    }

    let mut best_mu = f64::INFINITY;
    let mut meet_node = u32::MAX;

    for &(gid, dg) in &goal_seeds {
        let idx = gid as usize;
        if dg < g_b[idx] {
            g_b[idx] = dg;
            let (nlng, nlat) = nodes[idx];
            let h = fast_dist_m(nlng, nlat, start_lng, start_lat, m_per_deg_lng) * H_FACTOR;
            open_b.push(HeapItem { f: dg + h, node: gid });
            if g_f[idx].is_finite() {
                let cand = g_f[idx] + dg;
                if cand < best_mu {
                    best_mu = cand;
                    meet_node = gid;
                }
            }
        }
    }

    let mut visited = 0u32;
    let mut closest_f_node = start_seeds[0].0;
    let mut closest_f_dist = f64::INFINITY;

    while (!open_f.is_empty() || !open_b.is_empty()) && visited < max_expansions {
        let top_f = open_f.peek().map_or(f64::INFINITY, |x| x.f);
        let top_b = open_b.peek().map_or(f64::INFINITY, |x| x.f);

        // Optimality guarantee: every unexpanded start->goal path must pass through open_f AND open_b;
        // once either frontier's lowest admissible f-bound >= best_mu, best_mu is globally optimal.
        if meet_node != u32::MAX && top_f.max(top_b) >= best_mu {
            break;
        }

        let expand_forward = !open_f.is_empty() && (open_b.is_empty() || top_f <= top_b);

        if expand_forward {
            let item = match open_f.pop() {
                Some(x) => x,
                None => break,
            };
            let u = item.node as usize;
            if closed_f[u] != 0 {
                continue;
            }
            closed_f[u] = 1;
            visited += 1;

            let (ulng, ulat) = nodes[u];
            let dg = fast_dist_m(ulng, ulat, goal_lng, goal_lat, m_per_deg_lng);
            if dg < closest_f_dist {
                closest_f_dist = dg;
                closest_f_node = u as u32;
            }

            let gu = g_f[u];
            if g_b[u].is_finite() {
                let cand = gu + g_b[u];
                if cand < best_mu {
                    best_mu = cand;
                    meet_node = u as u32;
                }
            }

            let mut e = head[u];
            while e != u32::MAX {
                let ei = e as usize;
                let v_id = edge_to[ei];
                let v = v_id as usize;
                let ec = edge_cost[ei];
                e = edge_next[ei];
                if closed_f[v] != 0 {
                    continue;
                }
                let tentative = gu + (ec as f64);
                if tentative < g_f[v] {
                    g_f[v] = tentative;
                    parent_f[v] = u as u32;
                    let (vlng, vlat) = nodes[v];
                    let hv = fast_dist_m(vlng, vlat, goal_lng, goal_lat, m_per_deg_lng) * H_FACTOR;
                    open_f.push(HeapItem { f: tentative + hv, node: v_id });
                    if g_b[v].is_finite() {
                        let cand = tentative + g_b[v];
                        if cand < best_mu {
                            best_mu = cand;
                            meet_node = v_id;
                        }
                    }
                }
            }
        } else {
            let item = match open_b.pop() {
                Some(x) => x,
                None => break,
            };
            let u = item.node as usize;
            if closed_b[u] != 0 {
                continue;
            }
            closed_b[u] = 1;
            visited += 1;

            let gu = g_b[u];
            if g_f[u].is_finite() {
                let cand = g_f[u] + gu;
                if cand < best_mu {
                    best_mu = cand;
                    meet_node = u as u32;
                }
            }

            let mut e = head[u];
            while e != u32::MAX {
                let ei = e as usize;
                let v_id = edge_to[ei];
                let v = v_id as usize;
                let ec = edge_cost[ei];
                e = edge_next[ei];
                if closed_b[v] != 0 {
                    continue;
                }
                let tentative = gu + (ec as f64);
                if tentative < g_b[v] {
                    g_b[v] = tentative;
                    parent_b[v] = u as u32;
                    let (vlng, vlat) = nodes[v];
                    let hv = fast_dist_m(vlng, vlat, start_lng, start_lat, m_per_deg_lng) * H_FACTOR;
                    open_b.push(HeapItem { f: tentative + hv, node: v_id });
                    if g_f[v].is_finite() {
                        let cand = g_f[v] + tentative;
                        if cand < best_mu {
                            best_mu = cand;
                            meet_node = v_id;
                        }
                    }
                }
            }
        }
    }

    // Reconstruct path
    let mut path_nodes: Vec<u32> = Vec::new();
    let reached: u32;

    if meet_node != u32::MAX {
        reached = 1;
        let mut cur = meet_node;
        while cur != u32::MAX {
            path_nodes.push(cur);
            cur = parent_f[cur as usize];
        }
        path_nodes.reverse();
        cur = parent_b[meet_node as usize];
        while cur != u32::MAX {
            path_nodes.push(cur);
            cur = parent_b[cur as usize];
        }
    } else {
        reached = 0;
        let mut cur = closest_f_node;
        while cur != u32::MAX {
            path_nodes.push(cur);
            cur = parent_f[cur as usize];
        }
        path_nodes.reverse();
    }

    if path_nodes.len() < 2 {
        return 0;
    }

    let out_coords = &mut *RESULT_COORDS.0.get();
    out_coords.reserve(path_nodes.len() * 2);
    for &nid in &path_nodes {
        let (lng, lat) = nodes[nid as usize];
        out_coords.push(lng);
        out_coords.push(lat);
    }

    *RESULT_META.0.get() = [reached, visited, n as u32];
    path_nodes.len() as u32
}

//! The WGSL kernels of a column block's compile on the GPU through `wgpu` ([`super::build`]), made for one table shape
//! from its constant tables ([`BuildPrep`]).
//!
//! Taken from the NVIDIA benchmark (`midnight-experiments/ipir-benchmark-nvidia`, commit `88fe02c`),
//! `gpu/block-build.ts`, Apache-2.0: each template below is the text of that file's template literal for the same
//! kernel, character for character, its substitutions named here (`${name}`) and filled from [`BuildPrep`] as the
//! benchmark's `commonWgsl`, `hintsWgsl`, `aggregationWgsl`, `chainsWgsl` and `compileWgsl` fill them from its tables'
//! header. So every kernel's text, for every table shape, is the text the benchmark compiles (`tests/kernels.rs` checks
//! it by SHA-256 at four shapes, against the benchmark's own functions run on the same tables).
//!
//! What WGSL lacks, written out as the benchmark writes it: no 64-bit integers (a 54-bit word is two `u32`, low and
//! high; the aggregation's 128-bit sums are four, the CRT's 90-bit sum three); no `mulhi` (the high half of a 32 × 32
//! product from four 16 × 16 products); no subgroup barrier (`workgroupBarrier()` between a transform's stages). The
//! exact dot products of the hints and the chain steps run over the three 30-bit primes of [`crate::device::rns32`].
//!
//! The kernels and their workgroups, one compute pass a stage (the order of [`all`]):
//!
//! 1. Hints: `hint_columns`, one workgroup of 1,024 a column, each polynomial's transform in workgroup memory
//!    (3 × 2,048 words).
//! 2. Aggregation: `agg_gather`, the `i64Stages` stages of `agg_stage64`, `agg_widen`, then `agg_last`, which writes
//!    each aggregation row to its slot of the chains (workgroups of 256).
//! 3. Chains: `trace_chains`, one workgroup of 1,024 a chain, every one of its 1,023 dependent steps in one dispatch
//!    (4 × 2,048 words of workgroup memory: 32 KB).
//! 4. Compile: `zero_rows` (the input's rows no step writes, run with the hints), log2(d) stages of `cmp_stage`, then
//!    `cmp_matrix` (workgroups of 32 × 8, a 32 × 33 tile in workgroup memory), the matrix row-major as the CPU stores it.
//!
//! The device must be opened with [`INVOCATIONS`] invocations a workgroup, as many on x, and [`WORKGROUP_STORAGE`]
//! bytes of workgroup memory: WebGPU's defaults are 256 and 16 KB.

use crate::device::BuildPrep;

/// Invocations of a workgroup of the hint and chain kernels (d / 2), and the largest workgroup on x the device must
/// take.
pub const INVOCATIONS: u32 = 1024;

/// Bytes of workgroup memory the chain kernel takes (4 × d words).
pub const WORKGROUP_STORAGE: u32 = 32768;

/// The sections of one table's constants every kernel but the hints' product reads (`K`), in their order there.
pub const KC_SECTIONS: [&str; 8] = [
    "tables",
    "gadgetT",
    "gadgetQ",
    "exps",
    "invExps",
    "phatRows",
    "slotOfRow",
    "missingRows",
];

/// Where one table's sections lie in `K`: each one's first word, in the order of [`KC_SECTIONS`], and the length in
/// words, a multiple of 64 so that tables can follow one another (the benchmark's `kcLayout`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KcLayout {
    pub offsets: [usize; 8],
    pub words: usize,
}

/// The layout of `prep`'s sections in `K`.
pub fn kc_layout(prep: &BuildPrep) -> KcLayout {
    let mut offsets = [0; 8];
    let mut at = 0;
    for (offset, name) in offsets.iter_mut().zip(KC_SECTIONS) {
        *offset = at;
        at += prep.section(name).map_or(0, <[u32]>::len);
    }
    KcLayout {
        offsets,
        words: at.div_ceil(64) * 64,
    }
}

/// `prep`'s sections laid out as one table's `K` ([`kc_layout`]), the padding zeros.
pub fn kc_words(prep: &BuildPrep) -> Vec<u32> {
    let layout = kc_layout(prep);
    let mut words = vec![0u32; layout.words];
    for (&offset, name) in layout.offsets.iter().zip(KC_SECTIONS) {
        let section = prep.section(name).unwrap_or_default();
        words[offset..offset + section.len()].copy_from_slice(section);
    }
    words
}

/// The hints' own operands (`KH`): the prepared query masks, then their quotients.
pub fn kh_words(prep: &BuildPrep) -> Vec<u32> {
    [prep.hint_t.as_slice(), prep.hint_q.as_slice()].concat()
}

/// The kernels of the build, in the order of [`all`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kernel {
    Hints,
    Zero,
    Gather,
    Stage64,
    Widen,
    Last,
    Chains,
    CmpStage,
    CmpMatrix,
}

impl Kernel {
    /// Every kernel, in the order the build's stages run them.
    pub const ALL: [Kernel; 9] = [
        Kernel::Hints,
        Kernel::Zero,
        Kernel::Gather,
        Kernel::Stage64,
        Kernel::Widen,
        Kernel::Last,
        Kernel::Chains,
        Kernel::CmpStage,
        Kernel::CmpMatrix,
    ];

    /// Its entry point.
    pub fn entry(self) -> &'static str {
        match self {
            Kernel::Hints => "hint_columns",
            Kernel::Zero => "zero_rows",
            Kernel::Gather => "agg_gather",
            Kernel::Stage64 => "agg_stage64",
            Kernel::Widen => "agg_widen",
            Kernel::Last => "agg_last",
            Kernel::Chains => "trace_chains",
            Kernel::CmpStage => "cmp_stage",
            Kernel::CmpMatrix => "cmp_matrix",
        }
    }

    /// Its workgroup's size.
    pub fn workgroup(self) -> [u32; 3] {
        match self {
            Kernel::Hints | Kernel::Chains => [INVOCATIONS, 1, 1],
            Kernel::CmpMatrix => [32, 8, 1],
            _ => [256, 1, 1],
        }
    }

    /// Whether its text depends on the table's rows: the hints' (every kernel's text names the rows, but only the
    /// hints read them, so a set of tables of several shapes runs one copy of the others).
    pub fn per_shape(self) -> bool {
        self == Kernel::Hints
    }

    /// Its WGSL for a table of `prep`'s shape.
    pub fn wgsl(self, prep: &BuildPrep) -> String {
        let common = common(prep);
        let d = prep.d as u64;
        match self {
            Kernel::Hints => fill(
                HINTS,
                &[
                    ("common", &common),
                    ("buf_words", &(3 * d).to_string()),
                    ("ntt", NTT),
                    ("crt", CRT),
                ],
            ),
            Kernel::Gather => fill(GATHER, &[("common", &common)]),
            Kernel::Stage64 => fill(STAGE64, &[("common", &common), ("stage_rows", STAGE_ROWS)]),
            Kernel::Widen => fill(
                WIDEN,
                &[
                    ("common", &common),
                    ("stage_rows", STAGE_ROWS),
                    ("wide", WIDE),
                ],
            ),
            Kernel::Last => fill(LAST, &[("common", &common), ("wide", WIDE)]),
            Kernel::Chains => fill(
                CHAINS,
                &[
                    ("common", &common),
                    ("buf_words", &(4 * d).to_string()),
                    ("ntt", NTT),
                    ("crt", CRT),
                    ("z_mask", &u((1 << prep.gadget_bits) - 1)),
                    ("half_z", &u(1 << (prep.gadget_bits - 1))),
                    ("rounding", &u(1 << (prep.dropped_bits - 1))),
                ],
            ),
            Kernel::Zero => fill(ZERO, &[("common", &common)]),
            Kernel::CmpStage => fill(
                CMP_STAGE,
                &[("common", &common), ("stage_rows", STAGE_ROWS)],
            ),
            Kernel::CmpMatrix => fill(CMP_MATRIX, &[("common", &common)]),
        }
    }

    /// Its label on the device.
    pub fn label(self) -> String {
        format!("IPIR+SP block build {}", self.entry())
    }
}

/// A number as a WGSL `u32` literal, as the benchmark writes it (`${x >>> 0}u`).
fn u(x: u64) -> String {
    format!("{}u", x as u32)
}

/// `template` with each `${name}` replaced by its value in `values`, in one pass (a value's own text is not searched).
/// Every name a template holds has a value: the templates are this file's constants.
fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut out =
        String::with_capacity(template.len() + values.iter().map(|(_, v)| v.len()).sum::<usize>());
    let mut rest = template;
    while let Some(at) = rest.find("${") {
        out.push_str(&rest[..at]);
        let end = at + rest[at..].find('}').expect("a substitution ends with }");
        let name = &rest[at + 2..end];
        let value = values
            .iter()
            .find(|(n, _)| *n == name)
            .unwrap_or_else(|| panic!("no value for the substitution {name}"))
            .1;
        out.push_str(value);
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out
}

/// The constants and helpers every kernel starts with, for `prep`'s shape (the benchmark's `commonWgsl`).
fn common(prep: &BuildPrep) -> String {
    let c = &prep.crt;
    let half = c.product / 2;
    let layout = kc_layout(prep);
    let word = |x: u128, i: u32| u((x >> (32 * i)) as u64);
    let values: Vec<(&str, String)> = vec![
        ("d", u(prep.d as u64)),
        ("logd", u(u64::from(prep.d.trailing_zeros()))),
        ("half_d", u(prep.d as u64 / 2)),
        ("rows", u(prep.rows as u64)),
        ("polys", u(prep.polys as u64)),
        ("steps", u(prep.steps as u64)),
        ("bits", u(u64::from(prep.gadget_bits))),
        ("dropped", u(u64::from(prep.dropped_bits))),
        ("qmask_hi", u((1 << (prep.q.trailing_zeros() - 32)) - 1)),
        ("p0", u(u64::from(c.p[0]))),
        ("p1", u(u64::from(c.p[1]))),
        ("p2", u(u64::from(c.p[2]))),
        ("inv01", u(u64::from(c.inv01))),
        ("inv01q", u(u64::from(c.inv01q))),
        ("inv012", u(u64::from(c.inv012))),
        ("inv012q", u(u64::from(c.inv012q))),
        ("p0_mod_p2", u(u64::from(c.p0_mod_p2))),
        ("p0_mod_p2q", u(u64::from(c.p0_mod_p2q))),
        ("p01_lo", word(u128::from(c.p01), 0)),
        ("p01_hi", word(u128::from(c.p01), 1)),
        ("prod0", word(c.product, 0)),
        ("prod1", word(c.product, 1)),
        ("half0", word(half, 0)),
        ("half1", word(half, 1)),
        ("half2", word(half, 2)),
        ("kc_words", u(layout.words as u64)),
        ("k_tables", u(layout.offsets[0] as u64)),
        ("k_gadget_t", u(layout.offsets[1] as u64)),
        ("k_gadget_q", u(layout.offsets[2] as u64)),
        ("k_exps", u(layout.offsets[3] as u64)),
        ("k_inv_exps", u(layout.offsets[4] as u64)),
        ("k_phat_rows", u(layout.offsets[5] as u64)),
        ("k_slot_of_row", u(layout.offsets[6] as u64)),
        ("k_missing_rows", u(layout.offsets[7] as u64)),
    ];
    let values: Vec<(&str, &str)> = values.iter().map(|(n, v)| (*n, v.as_str())).collect();
    fill(COMMON, &values)
}

/// One kernel of the build for a table shape: its entry point, its label and its WGSL.
pub struct BuildKernel {
    pub kernel: Kernel,
    pub label: String,
    pub wgsl: String,
}

/// Every kernel of the build for `prep`'s shape, in the order of [`Kernel::ALL`].
pub fn all(prep: &BuildPrep) -> Vec<BuildKernel> {
    Kernel::ALL
        .iter()
        .map(|&kernel| BuildKernel {
            kernel,
            label: kernel.label(),
            wgsl: kernel.wgsl(prep),
        })
        .collect()
}

// The templates: the benchmark's template literals, their substitutions named. Not formatted: their text is the
// benchmark's.

/// The constants and scalar helpers every kernel starts with (`commonWgsl`).
const COMMON: &str = r#"
const D = ${d};
const LOGD = ${logd};
const HALF_D = ${half_d};
const ROWS = ${rows};
const POLYS = ${polys};
const STEPS = ${steps};
const BITS = ${bits};
const DROPPED = ${dropped};
const QMASK_HI = ${qmask_hi};
const P0 = ${p0};
const P1 = ${p1};
const P2 = ${p2};
const INV01 = ${inv01};
const INV01Q = ${inv01q};
const INV012 = ${inv012};
const INV012Q = ${inv012q};
const P0_MOD_P2 = ${p0_mod_p2};
const P0_MOD_P2Q = ${p0_mod_p2q};
const P01_LO = ${p01_lo};
const P01_HI = ${p01_hi};
const PROD0 = ${prod0};
const PROD1 = ${prod1};
const HALF0 = ${half0};
const HALF1 = ${half1};
const HALF2 = ${half2};
// First words of the sections of one table's constants in K, and their length. Per prime, the transform tables are
// fwd, fwdq, inv, invq (D words each).
const KC_WORDS = ${kc_words};
const K_TABLES = ${k_tables};
const K_GADGET_T = ${k_gadget_t};
const K_GADGET_Q = ${k_gadget_q};
const K_EXPS = ${k_exps};
const K_INV_EXPS = ${k_inv_exps};
const K_PHAT_ROWS = ${k_phat_rows};
const K_SLOT_OF_ROW = ${k_slot_of_row};
const K_MISSING_ROWS = ${k_missing_rows};

// The high word of a 32 x 32 product, from 16-bit halves.
fn mulhi32(a: u32, b: u32) -> u32 {
  let al = a & 0xffffu; let ah = a >> 16u; let bl = b & 0xffffu; let bh = b >> 16u;
  let ll = al * bl; let lh = al * bh; let hl = ah * bl; let hh = ah * bh;
  let mid = (ll >> 16u) + (lh & 0xffffu) + (hl & 0xffffu);
  return hh + (lh >> 16u) + (hl >> 16u) + (mid >> 16u);
}
// x * w mod p in [0, 2p), wq = floor(w 2^32 / p).
fn mul_shoup32(x: u32, w: u32, wq: u32, p: u32) -> u32 {
  return x * w - mulhi32(x, wq) * p;
}
fn red32(x: u32, m: u32) -> u32 {
  return select(x, x - m, x >= m);
}
fn neg64(a: vec2<u32>) -> vec2<u32> {
  return vec2<u32>(0u - a.x, (0u - a.y) - select(0u, 1u, a.x != 0u));
}
fn add64(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  let lo = a.x + b.x;
  return vec2<u32>(lo, a.y + b.y + select(0u, 1u, lo < a.x));
}
fn sub64(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  return vec2<u32>(a.x - b.x, a.y - b.y - select(0u, 1u, a.x < b.x));
}
fn bitrev(x: u32) -> u32 {
  return reverseBits(x) >> (32u - LOGD);
}"#;

/// The CRT of three residues, centred and reduced modulo q (`CRT_WGSL`).
const CRT: &str = r#"
fn crt3(r0: u32, r1: u32, r2: u32) -> vec2<u32> {
  let t1 = red32(mul_shoup32(red32(r1 + P1 - red32(r0, P1), P1), INV01, INV01Q, P1), P1);
  let a = red32(mul_shoup32(t1, P0_MOD_P2, P0_MOD_P2Q, P2), P2);
  let x2 = red32(red32(r0, P2) + a, P2);
  let t2 = red32(mul_shoup32(red32(r2 + P2 - x2, P2), INV012, INV012Q, P2), P2);
  // x = r0 + p0 t1 + (p0 p1) t2 < 2^90, in three words (s0, s1, s2).
  let m_lo = P0 * t1;
  let m_hi = mulhi32(P0, t1);
  let w0 = r0 + m_lo;
  let w1 = m_hi + select(0u, 1u, w0 < m_lo);
  let a_lo = P01_LO * t2;
  let a_hi = mulhi32(P01_LO, t2);
  let b_lo = P01_HI * t2;
  let b_hi = mulhi32(P01_HI, t2);
  let s0 = w0 + a_lo;
  let c0 = select(0u, 1u, s0 < a_lo);
  let mid = a_hi + b_lo;
  let cm = select(0u, 1u, mid < a_hi);
  let s1a = w1 + mid;
  let c1a = select(0u, 1u, s1a < mid);
  let s1 = s1a + c0;
  let c1b = select(0u, 1u, s1 < c0);
  let s2 = b_hi + cm + c1a + c1b;
  // Above half the product: the integer is x - product. Only its low 64 bits are needed.
  let above = s2 > HALF2 || (s2 == HALF2 && (s1 > HALF1 || (s1 == HALF1 && s0 > HALF0)));
  let lo = select(s0, s0 - PROD0, above);
  let hi = select(s1, s1 - PROD1 - select(0u, 1u, s0 < PROD0), above);
  return vec2<u32>(lo, hi & QMASK_HI);
}"#;

/// One butterfly of a transform in workgroup memory (`NTT_WGSL`).
const NTT: &str = r#"
fn fwd_bfly(o: u32, b: u32, lt: u32, tab: u32, p: u32) {
  let t = 1u << lt;
  let i = b >> lt;
  let ix = o + (i << (lt + 1u)) + (b & (t - 1u));
  let iy = ix + t;
  let m = HALF_D >> lt;
  let w = K[tab + m + i];
  let wq = K[tab + D + m + i];
  let two_p = 2u * p;
  let cx = red32(buf[ix], two_p);
  let v = mul_shoup32(buf[iy], w, wq, p);
  buf[ix] = cx + v;
  buf[iy] = cx + two_p - v;
}
fn inv_bfly(o: u32, b: u32, lt: u32, tab: u32, p: u32) {
  let t = 1u << lt;
  let i = b >> lt;
  let ix = o + (i << (lt + 1u)) + (b & (t - 1u));
  let iy = ix + t;
  let h = HALF_D >> lt;
  let w = K[tab + 2u * D + h + i];
  let wq = K[tab + 3u * D + h + i];
  let two_p = 2u * p;
  let x = buf[ix];
  let y = buf[iy];
  buf[ix] = red32(x + y, two_p);
  buf[iy] = mul_shoup32(x + two_p - y, w, wq, p);
}
fn prime(j: u32) -> u32 {
  return select(select(P2, P1, j == 1u), P0, j == 0u);
}"#;

/// Stage 1, the hints (`hintsWgsl`).
const HINTS: &str = r#"${common}
@group(0) @binding(0) var<storage, read> cells: array<u32>;        // 16-bit cells, column-major, two per word
@group(0) @binding(1) var<storage, read> K: array<u32>;            // this table's constants
@group(0) @binding(2) var<storage, read> KH: array<u32>;           // the prepared query masks: [prime][poly][D], then their quotients
@group(0) @binding(3) var<storage, read_write> masks: array<u32>;  // [col][D] words of 54 bits, (low, high)
var<workgroup> buf: array<u32, ${buf_words}>;               // three primes
${ntt}
${crt}
fn cell(i: u32) -> u32 {
  return (cells[i >> 1u] >> ((i & 1u) * 16u)) & 0xffffu;
}

@compute @workgroup_size(1024)
fn hint_columns(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
  let col = wg.x;
  let e0 = 2u * tid;
  let e1 = e0 + 1u;
  var acc: array<u32, 6>;
  for (var poly = 0u; poly < POLYS; poly++) {
    let src = col * ROWS + poly * D;
    let x0 = cell(src + tid);
    let x1 = cell(src + tid + HALF_D);
    workgroupBarrier();   // the previous products have read their elements
    for (var j = 0u; j < 3u; j++) {
      buf[j * D + tid] = x0;
      buf[j * D + tid + HALF_D] = x1;
    }
    for (var s = 0u; s < LOGD; s++) {
      workgroupBarrier();
      for (var j = 0u; j < 3u; j++) {
        fwd_bfly(j * D, tid, LOGD - 1u - s, K_TABLES + j * 4u * D, prime(j));
      }
    }
    for (var j = 0u; j < 3u; j++) {
      let p = prime(j);
      let w = (j * POLYS + poly) * D;
      let wq = (3u * POLYS + j * POLYS + poly) * D;
      let v0 = red32(red32(buf[j * D + e0], 2u * p), p);
      let v1 = red32(red32(buf[j * D + e1], 2u * p), p);
      acc[2u * j] = red32(acc[2u * j] + red32(mul_shoup32(v0, KH[w + e0], KH[wq + e0], p), p), p);
      acc[2u * j + 1u] = red32(acc[2u * j + 1u] + red32(mul_shoup32(v1, KH[w + e1], KH[wq + e1], p), p), p);
    }
  }
  for (var j = 0u; j < 3u; j++) {
    buf[j * D + e0] = acc[2u * j];
    buf[j * D + e1] = acc[2u * j + 1u];
  }
  for (var lt = 0u; lt < LOGD; lt++) {
    if (lt > 0u) { workgroupBarrier(); }
    for (var j = 0u; j < 3u; j++) {
      inv_bfly(j * D, tid, lt, K_TABLES + j * 4u * D, prime(j));
    }
  }
  for (var k = 0u; k < 2u; k++) {
    let i = tid + k * HALF_D;
    let v = crt3(red32(buf[i], P0), red32(buf[D + i], P1), red32(buf[2u * D + i], P2));
    let at = 2u * (col * D + i);
    masks[at] = v.x;
    masks[at + 1u] = v.y;
  }
}"#;

/// The butterfly rows of one ring-FFT stage, of the aggregation and the compile (`STAGE_ROWS_WGSL`).
const STAGE_ROWS: &str = r#"
struct Len { len: u32 }
@group(0) @binding(2) var<uniform> stage: Len;
struct StageRows { ru: u32, rv: u32, vi: u32, negate: bool }
// The butterfly of a length-len stage at coefficient i of pair: rows u = block + kk, v = u + len/2,
// rot = 2 (D/len) kk; u' = u + X^rot v, v' = u - X^rot v (negacyclic).
fn stage_rows(len: u32, pair: u32, i: u32) -> StageRows {
  let half_len = len >> 1u;
  let block = (pair / half_len) * len;
  let kk = pair % half_len;
  let ru = block + kk;
  let rot = 2u * (D / len) * kk;
  let negate = i < rot;
  return StageRows(ru, ru + half_len, select(i - rot, D - rot + i, negate), negate);
}"#;

/// Stage 2, the aggregation's gather (`aggregationWgsl(prep, "gather")`).
const GATHER: &str = r#"${common}
@group(0) @binding(0) var<storage, read> masks: array<u32>;     // [col][D] (low, high)
@group(0) @binding(1) var<storage, read_write> a: array<u32>;   // [D][D] i64 as (low, high)
// polys[k][(j + k) mod D] = +-(k == 0 ? m_j[0] : -m_j[D - k]), stored at row bitrev(k).
@compute @workgroup_size(256)
fn agg_gather(@builtin(global_invocation_id) gid: vec3<u32>) {
  let m = gid.x;
  let k = gid.y;
  let j = (m - k) & (D - 1u);
  let at_mask = 2u * (j * D + select(D - k, 0u, k == 0u));
  var c = vec2<u32>(masks[at_mask], masks[at_mask + 1u]);
  if ((k != 0u) != (j + k >= D)) { c = neg64(c); }
  let at = 2u * (bitrev(k) * D + m);
  a[at] = c.x;
  a[at + 1u] = c.y;
}"#;

/// The aggregation's stages exact in i64 (`aggregationWgsl(prep, "stage64")`).
const STAGE64: &str = r#"${common}
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;
${stage_rows}
// A stage whose public bound len (q - 1) fits i64, exact in i64 as the CPU does.
@compute @workgroup_size(256)
fn agg_stage64(@builtin(global_invocation_id) gid: vec3<u32>) {
  let r = stage_rows(stage.len, gid.y, gid.x);
  let iu = 2u * (r.ru * D + gid.x);
  let it = 2u * (r.rv * D + r.vi);
  let x = vec2<u32>(src[iu], src[iu + 1u]);
  var t = vec2<u32>(src[it], src[it + 1u]);
  if (r.negate) { t = neg64(t); }
  let nu = add64(x, t);
  let nv = sub64(x, t);
  let iv = 2u * (r.rv * D + gid.x);
  dst[iu] = nu.x;
  dst[iu + 1u] = nu.y;
  dst[iv] = nv.x;
  dst[iv + 1u] = nv.y;
}"#;

/// 128-bit helpers of the aggregation's last two stages (`aggregationWgsl`'s `wide`).
const WIDE: &str = r#"
fn neg128(a: vec4<u32>) -> vec4<u32> {
  let x = 0u - a.x;
  let b1 = select(0u, 1u, a.x != 0u);
  let y = (0u - a.y) - b1;
  let b2 = select(0u, 1u, a.y != 0u || b1 == 1u);
  let z = (0u - a.z) - b2;
  let b3 = select(0u, 1u, a.z != 0u || b2 == 1u);
  return vec4<u32>(x, y, z, (0u - a.w) - b3);
}
fn add128(a: vec4<u32>, b: vec4<u32>) -> vec4<u32> {
  let x = a.x + b.x;
  let c1 = select(0u, 1u, x < a.x);
  let y0 = a.y + b.y;
  let y = y0 + c1;
  let c2 = select(0u, 1u, y0 < a.y) + select(0u, 1u, y < y0);
  let z0 = a.z + b.z;
  let z = z0 + c2;
  let c3 = select(0u, 1u, z0 < a.z) + select(0u, 1u, z < z0);
  return vec4<u32>(x, y, z, a.w + b.w + c3);
}"#;

/// The aggregation's first stage past the i64 bound (`aggregationWgsl(prep, "widen")`).
const WIDEN: &str = r#"${common}
@group(0) @binding(0) var<storage, read> src: array<u32>;         // i64 as (low, high)
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;   // i128, four words
${stage_rows}
${wide}
fn widen(x: vec2<u32>) -> vec4<u32> {
  let s = select(0u, 0xffffffffu, (x.y >> 31u) == 1u);
  return vec4<u32>(x.x, x.y, s, s);
}
// The first stage past the i64 bound: reads i64, writes i128.
@compute @workgroup_size(256)
fn agg_widen(@builtin(global_invocation_id) gid: vec3<u32>) {
  let r = stage_rows(stage.len, gid.y, gid.x);
  let iu = 2u * (r.ru * D + gid.x);
  let it = 2u * (r.rv * D + r.vi);
  let x = widen(vec2<u32>(src[iu], src[iu + 1u]));
  var t = widen(vec2<u32>(src[it], src[it + 1u]));
  if (r.negate) { t = neg128(t); }
  let nu = add128(x, t);
  let nv = add128(x, neg128(t));
  let ou = 4u * (r.ru * D + gid.x);
  let ov = 4u * (r.rv * D + gid.x);
  dst[ou] = nu.x; dst[ou + 1u] = nu.y; dst[ou + 2u] = nu.z; dst[ou + 3u] = nu.w;
  dst[ov] = nv.x; dst[ov + 1u] = nv.y; dst[ov + 2u] = nv.z; dst[ov + 3u] = nv.w;
}"#;

/// The aggregation's last stage, written to the chains' slots (`aggregationWgsl(prep, "last")`).
const LAST: &str = r#"${common}
@group(0) @binding(0) var<storage, read> src: array<u32>;           // i128, four words
@group(0) @binding(1) var<storage, read_write> slots: array<u32>;   // [slot][D] (low, high)
@group(0) @binding(2) var<storage, read> K: array<u32>;
${wide}
// (x >> LOGD) mod q.
fn agg_final(x: vec4<u32>) -> vec2<u32> {
  return vec2<u32>((x.x >> LOGD) | (x.y << (32u - LOGD)), ((x.y >> LOGD) | (x.z << (32u - LOGD))) & QMASK_HI);
}
// The last stage (len = D) in i128, with the final shift and mask, written straight to each row's slot.
@compute @workgroup_size(256)
fn agg_last(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  let kk = gid.y;             // len = D: one block, rows kk and kk + D/2, rot = 2 kk
  let rot = 2u * kk;
  let negate = i < rot;
  let vi = select(i - rot, D - rot + i, negate);
  let iu = 4u * (kk * D + i);
  let it = 4u * ((kk + HALF_D) * D + vi);
  let x = vec4<u32>(src[iu], src[iu + 1u], src[iu + 2u], src[iu + 3u]);
  var t = vec4<u32>(src[it], src[it + 1u], src[it + 2u], src[it + 3u]);
  if (negate) { t = neg128(t); }
  let nu = agg_final(add128(x, t));
  let nv = agg_final(add128(x, neg128(t)));
  let ou = 2u * (K[K_SLOT_OF_ROW + kk] * D + i);
  let ov = 2u * (K[K_SLOT_OF_ROW + kk + HALF_D] * D + i);
  slots[ou] = nu.x; slots[ou + 1u] = nu.y;
  slots[ov] = nv.x; slots[ov + 1u] = nv.y;
}"#;

/// Stage 3, the two collapse chains (`chainsWgsl`).
const CHAINS: &str = r#"${common}
@group(0) @binding(0) var<storage, read_write> slots: array<u32>;   // [table][slot][D] (low, high)
@group(0) @binding(1) var<storage, read_write> phat: array<i32>;    // the compile input, [table][limb][row][D]
@group(0) @binding(2) var<storage, read> K: array<u32>;             // [table][KC_WORDS]
var<workgroup> buf: array<u32, ${buf_words}>;
${ntt}
${crt}
const Z_MASK = ${z_mask};
const HALF_Z = ${half_z};
const ROUNDING = ${rounding};
// A centered digit modulo p.
fn lift(v: i32, p: u32) -> u32 {
  return select(u32(v), u32(i32(p) + v), v < 0);
}

@compute @workgroup_size(1024)
fn trace_chains(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
  // Two workgroups per table: its two chains.
  let table = wg.x >> 1u;
  let chain = wg.x & 1u;
  let kb = table * KC_WORDS;
  let TAB0 = kb + K_TABLES;
  let TAB1 = TAB0 + 4u * D;
  let TAB2 = TAB0 + 8u * D;
  let GT = kb + K_GADGET_T;
  let GQ = kb + K_GADGET_Q;
  let slot0 = table * D + chain * HALF_D;
  let pb = table * 2u * D * D;
  let e0 = 2u * tid;
  let e1 = e0 + 1u;
  for (var step = 0u; step < STEPS; step++) {
    let idx = HALF_D - 1u - step;
    let gstep = chain * STEPS + step;
    let g = K[kb + K_EXPS + gstep];
    let ginv = K[kb + K_INV_EXPS + gstep];
    let prow = K[kb + K_PHAT_ROWS + gstep];
    let src = (slot0 + idx) * D;
    let dst = (slot0 + idx - 1u) * D;
    var dig: array<i32, 4>;     // [limb][k]
    var pos: array<u32, 2>;
    var neg: array<bool, 2>;
    for (var k = 0u; k < 2u; k++) {
      let i = tid + k * HALF_D;
      // x = (slot word + rounding) >> dropped bits, below 2^(qBits + 1 - dropped) (two words).
      let s_lo = slots[2u * (src + i)];
      let s_hi = slots[2u * (src + i) + 1u];
      let r_lo = s_lo + ROUNDING;
      let r_hi = s_hi + select(0u, 1u, r_lo < s_lo);
      let x_lo = (r_lo >> DROPPED) | (r_hi << (32u - DROPPED));
      let x_hi = r_hi >> DROPPED;
      // The centered digit of the low limb, then x = (x - digit) >> bits, which fits one word.
      let d0 = i32((x_lo + HALF_Z) & Z_MASK) - i32(HALF_Z);
      let d0u = u32(d0);
      let y_lo = x_lo - d0u;
      let y_hi = x_hi - select(0u, 0xffffffffu, d0 < 0) - select(0u, 1u, x_lo < d0u);
      let x1 = (y_lo >> BITS) | (y_hi << (32u - BITS));
      let d1 = i32((x1 + HALF_Z) & Z_MASK) - i32(HALF_Z);
      dig[k] = d0;
      dig[2u + k] = d1;
      phat[pb + prow * D + i] = d0;
      phat[pb + (D + prow) * D + i] = d1;
      let e = (i * ginv) & (2u * D - 1u);
      pos[k] = e & (D - 1u);
      neg[k] = e >= D;
    }
    // A.
    for (var k = 0u; k < 2u; k++) {
      let v0 = select(dig[k], -dig[k], neg[k]);
      let v1 = select(dig[2u + k], -dig[2u + k], neg[k]);
      buf[pos[k]] = lift(v0, P0);
      buf[D + pos[k]] = lift(v1, P0);
      buf[2u * D + pos[k]] = lift(v0, P1);
      buf[3u * D + pos[k]] = lift(v1, P1);
    }
    for (var s = 0u; s < LOGD; s++) {
      let lt = LOGD - 1u - s;
      workgroupBarrier();
      fwd_bfly(0u, tid, lt, TAB0, P0);
      fwd_bfly(D, tid, lt, TAB0, P0);
      fwd_bfly(2u * D, tid, lt, TAB1, P1);
      fwd_bfly(3u * D, tid, lt, TAB1, P1);
    }
    for (var k = 0u; k < 2u; k++) {
      let e = e0 + k;
      let a0 = red32(red32(buf[e], 2u * P0), P0);
      let a1 = red32(red32(buf[D + e], 2u * P0), P0);
      var s = red32(mul_shoup32(a0, K[GT + e], K[GQ + e], P0), P0);
      s = red32(s + red32(mul_shoup32(a1, K[GT + D + e], K[GQ + D + e], P0), P0), P0);
      let b0 = red32(red32(buf[2u * D + e], 2u * P1), P1);
      let b1 = red32(red32(buf[3u * D + e], 2u * P1), P1);
      var s1 = red32(mul_shoup32(b0, K[GT + 2u * D + e], K[GQ + 2u * D + e], P1), P1);
      s1 = red32(s1 + red32(mul_shoup32(b1, K[GT + 3u * D + e], K[GQ + 3u * D + e], P1), P1), P1);
      buf[e] = s;
      buf[2u * D + e] = s1;
    }
    // B. The inverse's first stage of B0 and B2 touches only own elements; B1 and B3 are free once every
    // invocation has read them.
    inv_bfly(0u, tid, 0u, TAB0, P0);
    inv_bfly(2u * D, tid, 0u, TAB1, P1);
    workgroupBarrier();
    for (var k = 0u; k < 2u; k++) {
      let v0 = select(dig[k], -dig[k], neg[k]);
      let v1 = select(dig[2u + k], -dig[2u + k], neg[k]);
      buf[D + pos[k]] = lift(v0, P2);
      buf[3u * D + pos[k]] = lift(v1, P2);
    }
    for (var s = 0u; s < LOGD; s++) {
      workgroupBarrier();
      if (s + 1u < LOGD) {
        inv_bfly(0u, tid, s + 1u, TAB0, P0);
        inv_bfly(2u * D, tid, s + 1u, TAB1, P1);
      }
      fwd_bfly(D, tid, LOGD - 1u - s, TAB2, P2);
      fwd_bfly(3u * D, tid, LOGD - 1u - s, TAB2, P2);
    }
    for (var k = 0u; k < 2u; k++) {
      let e = e0 + k;
      let a0 = red32(red32(buf[D + e], 2u * P2), P2);
      let a1 = red32(red32(buf[3u * D + e], 2u * P2), P2);
      var s = red32(mul_shoup32(a0, K[GT + 4u * D + e], K[GQ + 4u * D + e], P2), P2);
      s = red32(s + red32(mul_shoup32(a1, K[GT + 5u * D + e], K[GQ + 5u * D + e], P2), P2), P2);
      buf[D + e] = s;
    }
    // C.
    for (var lt = 0u; lt < LOGD; lt++) {
      if (lt > 0u) { workgroupBarrier(); }
      inv_bfly(D, tid, lt, TAB2, P2);
    }
    for (var k = 0u; k < 2u; k++) {
      let i = tid + k * HALF_D;
      var val = crt3(red32(buf[i], P0), red32(buf[2u * D + i], P1), red32(buf[D + i], P2));
      let e = (i * g) & (2u * D - 1u);
      let at = 2u * (dst + (e & (D - 1u)));
      if (e >= D) {
        val = neg64(val);
        val.y = val.y & QMASK_HI;
      }
      let sum = add64(vec2<u32>(slots[at], slots[at + 1u]), val);
      slots[at] = sum.x;
      slots[at + 1u] = sum.y & QMASK_HI;
    }
    storageBarrier();
    workgroupBarrier();
  }
}"#;

/// The compile input's rows no chain step writes, set to zero (`compileWgsl(prep, "zero")`).
const ZERO: &str = r#"${common}
@group(0) @binding(0) var<storage, read_write> phat: array<i32>;
@group(0) @binding(1) var<storage, read> K: array<u32>;
// Rows of the compile input that no chain step writes (exponents the chains do not produce), set to zero.
@compute @workgroup_size(256)
fn zero_rows(@builtin(global_invocation_id) gid: vec3<u32>) {
  phat[(gid.z * D + K[K_MISSING_ROWS + gid.y]) * D + gid.x] = 0;
}"#;

/// Stage 4, one stage of the compile's ring FFT (`compileWgsl(prep, "stage")`).
const CMP_STAGE: &str = r#"${common}
@group(0) @binding(0) var<storage, read> src: array<i32>;         // [limb][D][D]
@group(0) @binding(1) var<storage, read_write> dst: array<i32>;
${stage_rows}
// One stage of the ring FFT at powers of X^2 over the generating polynomial (rows in bit-reversed order). The
// digits are below 2^(bits - 1) in magnitude and the transform grows them at most D times, so every value is an
// exact i32 (gpu_build_prep checks the bound).
@compute @workgroup_size(256)
fn cmp_stage(@builtin(global_invocation_id) gid: vec3<u32>) {
  let off = gid.z * D * D;
  let r = stage_rows(stage.len, gid.y, gid.x);
  let x = src[off + r.ru * D + gid.x];
  let y = src[off + r.rv * D + r.vi];
  let t = select(y, -y, r.negate);
  dst[off + r.ru * D + gid.x] = x + t;
  dst[off + r.rv * D + gid.x] = x - t;
}"#;

/// The compiled matrix, through a tile in workgroup memory (`compileWgsl(prep, "matrix")`).
const CMP_MATRIX: &str = r#"${common}
@group(0) @binding(0) var<storage, read> a: array<i32>;             // [limb][D][D]
@group(0) @binding(1) var<storage, read_write> matrix: array<i32>;  // [D][2 D], row-major
var<workgroup> tile: array<i32, 1056>;                              // 32 x 33
// matrix[r][limb D + j] = (r < j ? -x : x), x = a_limb[j][(r - j) mod D]. A 32 x 32 tile goes through workgroup
// memory so that the reads (along a row of a) and the writes (along a row of the matrix) are both contiguous.
@compute @workgroup_size(32, 8)
fn cmp_matrix(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
  let j0 = wg.x * 32u;
  let r0 = wg.y * 32u;
  let off = wg.z * D * D;
  for (var s = 0u; s < 4u; s++) {
    let jl = lid.y + 8u * s;
    let j = j0 + jl;
    let r = r0 + lid.x;
    let x = a[off + j * D + ((r - j) & (D - 1u))];
    tile[jl * 33u + lid.x] = select(x, -x, r < j);
  }
  workgroupBarrier();
  for (var s = 0u; s < 4u; s++) {
    let rl = lid.y + 8u * s;
    matrix[(r0 + rl) * (2u * D) + wg.z * D + j0 + lid.x] = tile[lid.x * 33u + rl];
  }
}"#;

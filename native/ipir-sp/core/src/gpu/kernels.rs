//! The WGSL kernels of the server's answer on a GPU: numbers modulo 2^54 carried in 32-bit words, since WGSL has no
//! 64-bit integers. Every result is exact.
//!
//! **The arithmetic** (upstream's `NativeServer::respond` for the two-mask profile, one request): the first pass,
//! for every column c, `Σ_r cell[r, c] · (x_r << 5) mod 2^54` (x_r the request's 49-bit selection word of row r, lifted
//! to the ring); the packing product, for every column block k, `H_k · K_g mod 2^54` (H_k the block's compiled matrix
//! of 2,048 × 4,096 signed entries, K_g the request's 4,096 key words of 54 bits); their sum, rounded to 22 bits as
//! `((v + 2^31) >> 32) mod 2^22` and packed at 22 bits, little-endian.
//!
//! **Limbs.** A 54-bit word w is four 16-bit limbs `(l0, l1, l2, l3)`, l3 of 6 bits, one `vec4<u32>`. A product with a
//! 16-bit cell, `cell · l_i`, fits 32 bits. A running sum keeps four 32-bit accumulators `T = (T0, T1, T2, T3)` of
//! weights 2^0, 2^16, 2^32, 2^48:
//!
//! ```text
//! P = cell · (l0, l1, l2, l3)
//! T += (P0 mod 2^16,  ⌊P0 / 2^16⌋ + P1 mod 2^16,  ⌊P1 / 2^16⌋ + P2,  P3)
//! ```
//!
//! T0 and T1 only ever receive 16-bit pieces, so they stay exact over at most 16,384 rows (T1 < 2 · 2^16 · 2^14 =
//! 2^31); a segment of the first pass is at most 2,048 rows. T2 and T3 wrap modulo 2^32, which is harmless since the
//! sum is needed modulo 2^54 and their weights are 2^32 and 2^48. `combine` turns T into the sum modulo 2^54 as
//! `vec2<u32>(low 32 bits, high 22 bits)`.
//!
//! The packing multiplies a signed 32-bit matrix entry h by a 54-bit key word. h = hs · 2^16 + h0, h0 = h mod 2^16
//! (unsigned) and hs = h >> 16 (arithmetic, in [−2^15, 2^15)): `h0 · l_i` fits 32 bits unsigned and `hs · l_i` fits
//! 32 bits signed, so both are exact `u32` products. The signed piece of weight 2^16, `hs · l0`, is split as
//! `(hs · l0) mod 2^16` (into T1) and its arithmetic shift by 16 (into T2); everything else lands as above. Over the
//! 4,096 key words T1 stays below 3 · 2^16 · 2^12 < 2^30. A compiled matrix's entries fit 27 signed bits at every
//! measured size; one wider than 32 bits keeps its table on the CPU.
//!
//! **Kernels** (64 invocations a workgroup; an invocation's number spans two grid dimensions when one is not enough):
//!
//! - `upload_cells`: a slab of a block's column-major cells (two 16-bit cells a word) into the table's chunks of rows,
//!   row-major, one word a pair of adjacent columns, at the capacity's row stride.
//! - `upload_matrix`: one block's compiled matrix, row-major (2,048 × 4,096), into its buffer column-major.
//! - `unpack_query`, `unpack_key`: a call's requests, as words, into the selection words' limbs `[row][request]` and
//!   the key words' limbs `[key word][request]`.
//! - `scan` (the first pass): one invocation a (group of 8 columns, group of G requests, segment of rows); it reads its
//!   segment's rows of 8 columns once and keeps 8 · G accumulators; the segment's sums go to a partial buffer
//!   `[segment][request][column]`. The row stride (the capacity's columns) and the width scanned (the served blocks'
//!   columns) are two parameters.
//! - `pack`: one invocation a (block, 4 rows of the block's matrix, group of G requests, segment of key words); partial
//!   sums into the same buffer, after the first pass's segments.
//! - `finish_answer`: one invocation a (request, 16 columns): the partial sums added modulo 2^54, rounded and packed
//!   (16 coefficients are 352 bits, 11 words). `finish_words` writes the unrounded sums instead, to check the first
//!   pass and the packing product on their own.
//!
//! G is 1 for a call of one request and 2 otherwise: more accumulators an invocation spill registers.

/// Invocations a workgroup.
pub const WORKGROUP: u32 = 64;

/// Bytes of every kernel's parameters: one uniform struct of 16 words.
pub const PARAMS_BYTES: u64 = 64;

/// Table columns an invocation of the first pass reads: one `vec4<u32>` of a row, two cells a word.
pub const SCAN_COLUMNS: usize = 8;

/// Matrix rows an invocation of the packing reads: one `vec4<u32>` of a column-major matrix.
pub const PACK_ROWS: usize = 4;

/// Most requests an invocation of the first pass and of the packing answers.
pub const MAX_REQUESTS_PER_INVOCATION: usize = 2;

const PARAMS: &str = "
struct Params {
  a0: u32, a1: u32, a2: u32, a3: u32, a4: u32, a5: u32, a6: u32, a7: u32,
  a8: u32, a9: u32, a10: u32, a11: u32, a12: u32, a13: u32, a14: u32, a15: u32,
}";

const ID: &str =
    "@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>";

fn id_let() -> String {
    format!("let id = gid.y * nwg.x * {WORKGROUP}u + gid.x;")
}

const MOD54: &str = "
const LOW16 = 0xFFFFu;
const HIGH22 = 0x3FFFFFu;
// (T0 + T1·2^16 + T2·2^32 + T3·2^48) mod 2^54 as (low 32 bits, high 22 bits).
fn combine(t: vec4<u32>) -> vec2<u32> {
  let lo = t.x + (t.y << 16u);
  let carry = select(0u, 1u, lo < t.x);
  let hi = (t.y >> 16u) + carry + t.z + (t.w << 16u);
  return vec2<u32>(lo, hi & HIGH22);
}
fn add54(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  let lo = a.x + b.x;
  let hi = a.y + b.y + select(0u, 1u, lo < a.x);
  return vec2<u32>(lo, hi & HIGH22);
}";

/// `upload_cells`. Parameters: a0 rows of the table (the slab's column length), a1 the slab's first column in the
/// table (even), a2 columns in the slab (even), a3 first row of the chunk, a4 rows in the chunk, a5 words a row of
/// the chunk (the capacity's columns / 2). One invocation an output word (pair of columns, row).
pub fn upload_cells() -> String {
    format!(
        "{PARAMS}
@group(0) @binding(0) var<storage, read> slab: array<u32>;
@group(0) @binding(1) var<storage, read_write> chunk: array<u32>;
@group(0) @binding(2) var<uniform> p: Params;

fn cell(index: u32) -> u32 {{
  return (slab[index >> 1u] >> ((index & 1u) * 16u)) & 0xFFFFu;
}}

@compute @workgroup_size({WORKGROUP})
fn upload_cells({ID}) {{
  {id}
  let pairs = p.a2 / 2u;
  if (id >= pairs * p.a4) {{ return; }}
  let r = id % p.a4;
  let pair = id / p.a4;
  let row = p.a3 + r;
  let c = 2u * pair;
  let lo = cell(c * p.a0 + row);
  let hi = cell((c + 1u) * p.a0 + row);
  chunk[r * p.a5 + (p.a1 + c) / 2u] = lo | (hi << 16u);
}}
",
        id = id_let()
    )
}

/// `upload_matrix`. Parameters: a0 rows of the block's matrix (2,048), a1 its columns (4,096), a2 the block's word
/// offset in the destination. One invocation an entry; reads row-major, writes column-major.
pub fn upload_matrix() -> String {
    format!(
        "{PARAMS}
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> dest: array<u32>;
@group(0) @binding(2) var<uniform> p: Params;

@compute @workgroup_size({WORKGROUP})
fn upload_matrix({ID}) {{
  {id}
  if (id >= p.a0 * p.a1) {{ return; }}
  let i = id % p.a0;
  let c = id / p.a0;
  dest[p.a2 + c * p.a0 + i] = source[i * p.a1 + c];
}}
",
        id = id_let()
    )
}

/// `unpack_query` and `unpack_key`, for selection words of `query_bits` lifted by `query_shift` and key words of
/// `key_bits`. Parameters: a0 requests, a1 requests padded (columns of the limb buffers), a2 words a request, a3 rows
/// of the table (selection words) or key words, a4 bit offset of the selection in a request, a5 bit offset of the key.
/// The requests' buffer ends with two words of zeros, so a 64-bit read near the end stays in bounds.
pub fn unpack(query_bits: u32, key_bits: u32, query_shift: u32) -> String {
    assert!((33..=64).contains(&query_bits) && (33..=64).contains(&key_bits));
    assert!((1..32).contains(&query_shift) && query_bits + query_shift <= 64);
    let q_mask_hi = (1u64 << (query_bits - 32)) - 1;
    let k_mask_hi = (1u64 << (key_bits - 32)) - 1;
    let id = id_let();
    format!(
        "{PARAMS}
@group(0) @binding(0) var<storage, read> raw: array<u32>;
@group(0) @binding(1) var<storage, read_write> limbs: array<vec4<u32>>;
@group(0) @binding(2) var<uniform> p: Params;

// 64 bits of the call from bit `bit` of the request starting at word `base`, little-endian.
fn bits64(base: u32, bit: u32) -> vec2<u32> {{
  let w = base + (bit >> 5u);
  let s = bit & 31u;
  let w0 = raw[w];
  let w1 = raw[w + 1u];
  if (s == 0u) {{ return vec2<u32>(w0, w1); }}
  let w2 = raw[w + 2u];
  return vec2<u32>((w0 >> s) | (w1 << (32u - s)), (w1 >> s) | (w2 << (32u - s)));
}}

fn limbs54(lo: u32, hi: u32) -> vec4<u32> {{
  return vec4<u32>(lo & 0xFFFFu, lo >> 16u, hi & 0xFFFFu, hi >> 16u);
}}

@compute @workgroup_size({WORKGROUP})
fn unpack_query({ID}) {{
  {id}
  if (id >= p.a0 * p.a3) {{ return; }}
  let b = id % p.a0;
  let r = id / p.a0;
  let x = bits64(b * p.a2, p.a4 + r * {query_bits}u);
  let hi = x.y & {q_mask_hi}u;
  // The lift to the ring: x << {query_shift}.
  let lo = x.x << {query_shift}u;
  let top = (hi << {query_shift}u) | (x.x >> {rest}u);
  limbs[r * p.a1 + b] = limbs54(lo, top);
}}

@compute @workgroup_size({WORKGROUP})
fn unpack_key({ID}) {{
  {id}
  if (id >= p.a0 * p.a3) {{ return; }}
  let b = id % p.a0;
  let i = id / p.a0;
  let x = bits64(b * p.a2, p.a5 + i * {key_bits}u);
  limbs[i * p.a1 + b] = limbs54(x.x, x.y & {k_mask_hi}u);
}}
",
        rest = 32 - query_shift
    )
}

/// `scan`, the first pass, for `g` requests an invocation (1 or 2), 8 adjacent columns an invocation, neighbouring
/// invocations taking neighbouring request groups. Parameters: a0 invocations a row of the width scanned (its columns
/// / 8), a1 rows a segment, a2 segments of this chunk, a3 first row of the chunk, a4 first segment of the chunk (in
/// the partial buffer), a5 requests padded, a6 request groups (a5 / g), a7 the width scanned (the partial buffer's
/// columns), a10 the row stride of the chunk in `vec4<u32>` (the capacity's columns / 8).
pub fn scan(g: usize) -> String {
    assert!((1..=MAX_REQUESTS_PER_INVOCATION).contains(&g));
    let js: Vec<usize> = (0..g).collect();
    let ms: Vec<usize> = (0..SCAN_COLUMNS).collect();
    let lanes = ["x", "y", "z", "w"];
    let cells = ms
        .iter()
        .map(|&m| {
            let word = format!("w.{}", lanes[m >> 1]);
            if m % 2 == 0 {
                format!("let c{m} = {word} & LOW16;")
            } else {
                format!("let c{m} = {word} >> 16u;")
            }
        })
        .collect::<Vec<_>>()
        .join("\n    ");
    let decl = js
        .iter()
        .flat_map(|&j| {
            ms.iter()
                .map(move |&m| format!("var a{m}_{j} = vec4<u32>(0u);"))
        })
        .collect::<Vec<_>>()
        .join("\n  ");
    let body = js
        .iter()
        .map(|&j| {
            let terms = ms
                .iter()
                .map(|&m| {
                    format!(
                        "let x{m} = vec4<u32>(c{m}) * l;
      a{m}_{j} += vec4<u32>(x{m}.x & LOW16, (x{m}.x >> 16u) + (x{m}.y & LOW16), (x{m}.y >> 16u) + x{m}.z, x{m}.w);"
                    )
                })
                .collect::<Vec<_>>()
                .join("\n      ");
            format!(
                "{{
      let l = q[base + {j}u];
      {terms}
    }}"
            )
        })
        .collect::<Vec<_>>()
        .join("\n    ");
    let stores = js
        .iter()
        .map(|&j| {
            let writes = ms
                .iter()
                .map(|&m| format!("partial[at + {m}u] = combine(a{m}_{j});"))
                .collect::<Vec<_>>()
                .join("\n    ");
            format!(
                "{{
    let at = ((p.a4 + s) * p.a5 + group * {g}u + {j}u) * p.a7 + {SCAN_COLUMNS}u * pair;
    {writes}
  }}"
            )
        })
        .collect::<Vec<_>>()
        .join("\n  ");
    format!(
        "{PARAMS}
{MOD54}
@group(0) @binding(0) var<storage, read> table: array<vec4<u32>>;
@group(0) @binding(1) var<storage, read> q: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> partial: array<vec2<u32>>;
@group(0) @binding(3) var<uniform> p: Params;

@compute @workgroup_size({WORKGROUP})
fn scan({ID}) {{
  {id}
  let group = id % p.a6;
  let rest = id / p.a6;
  let pair = rest % p.a0;
  let s = rest / p.a0;
  if (s >= p.a2) {{ return; }}
  {decl}
  let first = s * p.a1;
  for (var r = 0u; r < p.a1; r++) {{
    let local = first + r;
    let w = table[local * p.a10 + pair];
    {cells}
    let row = p.a3 + local;
    let base = row * p.a5 + group * {g}u;
    {body}
  }}
  {stores}
}}
",
        id = id_let()
    )
}

/// `pack`, the packing product, for `g` requests an invocation (1 or 2), 4 adjacent matrix rows an invocation,
/// neighbouring invocations taking neighbouring rows. Parameters: a0 blocks of this matrix buffer to pack, a1 the
/// buffer's first block, a2 key-word segments, a3 key words a segment, a4 requests padded, a5 request groups, a6 the
/// width scanned (the partial buffer's columns), a7 the packing's first segment in the partial buffer, a8 rows of a
/// block's matrix (2,048), a9 its columns (the 4,096 key words).
pub fn pack(g: usize) -> String {
    assert!((1..=MAX_REQUESTS_PER_INVOCATION).contains(&g));
    let js: Vec<usize> = (0..g).collect();
    let ns: Vec<usize> = (0..PACK_ROWS).collect();
    let lanes = ["x", "y", "z", "w"];
    let split = ns
        .iter()
        .map(|&n| {
            let e = format!("e.{}", lanes[n]);
            format!(
                "let h0_{n} = {e} & LOW16;\n    let hs_{n} = bitcast<u32>(bitcast<i32>({e}) >> 16u);"
            )
        })
        .collect::<Vec<_>>()
        .join("\n    ");
    let decl = js
        .iter()
        .flat_map(|&j| {
            ns.iter()
                .map(move |&n| format!("var a{n}_{j} = vec4<u32>(0u);"))
        })
        .collect::<Vec<_>>()
        .join("\n  ");
    let body = js
        .iter()
        .map(|&j| {
            let terms = ns
                .iter()
                .map(|&n| {
                    format!(
                        "{{
        let u = vec4<u32>(h0_{n}) * l;
        let v = vec4<u32>(hs_{n}) * l;
        a{n}_{j} += vec4<u32>(
          u.x & LOW16,
          (u.x >> 16u) + (u.y & LOW16) + (v.x & LOW16),
          (u.y >> 16u) + bitcast<u32>(bitcast<i32>(v.x) >> 16u) + u.z + v.y,
          u.w + v.z);
      }}"
                    )
                })
                .collect::<Vec<_>>()
                .join("\n      ");
            format!(
                "{{
      let l = y[base + {j}u];
      {terms}
    }}"
            )
        })
        .collect::<Vec<_>>()
        .join("\n    ");
    let stores = js
        .iter()
        .flat_map(|&j| {
            ns.iter().map(move |&n| {
                format!(
                    "partial[((p.a7 + kseg) * p.a4 + group * {g}u + {j}u) * p.a6 + col + {n}u] = combine(a{n}_{j});"
                )
            })
        })
        .collect::<Vec<_>>()
        .join("\n  ");
    format!(
        "{PARAMS}
{MOD54}
@group(0) @binding(0) var<storage, read> matrix: array<vec4<u32>>;
@group(0) @binding(1) var<storage, read> y: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> partial: array<vec2<u32>>;
@group(0) @binding(3) var<uniform> p: Params;

@compute @workgroup_size({WORKGROUP})
fn pack({ID}) {{
  {id}
  let per = p.a8 / {PACK_ROWS}u;
  let i = id % per;
  let rest = id / per;
  let group = rest % p.a5;
  let rest2 = rest / p.a5;
  let kseg = rest2 % p.a2;
  let kb = rest2 / p.a2;
  if (kb >= p.a0) {{ return; }}
  {decl}
  let first = kseg * p.a3;
  for (var c = first; c < first + p.a3; c++) {{
    let e = matrix[(kb * p.a9 + c) * per + i];
    {split}
    let base = c * p.a4 + group * {g}u;
    {body}
  }}
  let col = (p.a1 + kb) * p.a8 + {PACK_ROWS}u * i;
  {stores}
}}
",
        id = id_let()
    )
}

fn finish_common() -> String {
    format!(
        "{PARAMS}
{MOD54}
@group(0) @binding(0) var<storage, read> partial: array<vec2<u32>>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@group(0) @binding(2) var<uniform> p: Params;

// The sum over the segments of the partial buffer of one (request, column), modulo 2^54.
fn sum(index: u32) -> vec2<u32> {{
  var v = vec2<u32>(0u);
  let stride = p.a1 * p.a2;
  for (var s = 0u; s < p.a3; s++) {{ v = add54(v, partial[s * stride + index]); }}
  return v;
}}"
    )
}

/// `finish_answer`: the partial sums added modulo 2^54, rounded to 22 bits and packed. Parameters: a0 requests, a1
/// requests padded, a2 the width scanned, a3 segments. One invocation a (request, 16 columns), 11 output words each.
/// `fault` changes the rounding's shift (31 to 30), for the probe's negative control only.
pub fn finish_answer(response_bits: u32, q_bits: u32, fault: bool) -> String {
    assert!(
        response_bits == 22 && q_bits == 54,
        "the answer packing is written for 22-bit answers modulo 2^54"
    );
    let words = 11;
    let sums = (0..16)
        .map(|i| format!("let x{i} = round22(sum(base + {i}u));"))
        .collect::<Vec<_>>()
        .join("\n  ");
    let decl = (0..words)
        .map(|w| format!("var o{w} = 0u;"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut pack = Vec::new();
    for i in 0..16u32 {
        let bit = response_bits * i;
        let (w, s) = (bit >> 5, bit & 31);
        pack.push(if s == 0 {
            format!("o{w} |= x{i};")
        } else {
            format!("o{w} |= x{i} << {s}u;")
        });
        if s + response_bits > 32 {
            pack.push(format!("o{} |= x{i} >> {}u;", w + 1, 32 - s));
        }
    }
    let stores = (0..words)
        .map(|w| format!("out[at + {w}u] = o{w};"))
        .collect::<Vec<_>>()
        .join("\n  ");
    let shift = if fault { 30 } else { 31 };
    format!(
        "{common}

// ((v + 2^31) >> 32) mod 2^22
fn round22(v: vec2<u32>) -> u32 {{
  return (v.y + (v.x >> {shift}u)) & HIGH22;
}}

@compute @workgroup_size({WORKGROUP})
fn finish_answer({ID}) {{
  {id}
  let groups = p.a2 / 16u;
  if (id >= p.a0 * groups) {{ return; }}
  let b = id / groups;
  let k = id % groups;
  let base = b * p.a2 + k * 16u;
  {sums}
  {decl}
  {pack}
  let at = (b * groups + k) * {words}u;
  {stores}
}}
",
        common = finish_common(),
        id = id_let(),
        pack = pack.join("\n  ")
    )
}

/// `finish_words`: the unrounded sums (a `vec2<u32>` a request and column, request-major). Parameters as
/// [`finish_answer`]; one invocation a (request, column).
pub fn finish_words() -> String {
    format!(
        "{common}

@compute @workgroup_size({WORKGROUP})
fn finish_words({ID}) {{
  {id}
  if (id >= p.a0 * p.a2) {{ return; }}
  let v = sum(id);
  out[2u * id] = v.x;
  out[2u * id + 1u] = v.y;
}}
",
        common = finish_common(),
        id = id_let()
    )
}

/// One kernel of the variant: its name (the entry point) and its WGSL.
pub struct Kernel {
    pub entry: &'static str,
    pub label: String,
    pub wgsl: String,
}

/// Every kernel of the variant this backend runs, for 49-bit selection words, 54-bit key words and 22-bit answers:
/// the uploads, the unpacking, the first pass and the packing for 1 and 2 requests an invocation, both finishes.
pub fn all(fault: bool) -> Vec<Kernel> {
    let unpack = unpack(49, 54, 5);
    let mut kernels = vec![
        kernel("upload_cells", "upload cells", upload_cells()),
        kernel("upload_matrix", "upload matrix", upload_matrix()),
        kernel("unpack_query", "unpack query", unpack.clone()),
        kernel("unpack_key", "unpack key", unpack),
    ];
    for g in 1..=MAX_REQUESTS_PER_INVOCATION {
        kernels.push(kernel("scan", &format!("scan ({g})"), scan(g)));
        kernels.push(kernel("pack", &format!("pack ({g})"), pack(g)));
    }
    kernels.push(kernel(
        "finish_answer",
        "finish answer",
        finish_answer(22, 54, fault),
    ));
    kernels.push(kernel("finish_words", "finish words", finish_words()));
    kernels
}

fn kernel(entry: &'static str, label: &str, wgsl: String) -> Kernel {
    Kernel {
        entry,
        label: format!("IPIR+SP {label}"),
        wgsl,
    }
}

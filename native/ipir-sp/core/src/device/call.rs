//! How the native device backends (Metal, CUDA) lay out a call on their device, apart from the device itself: the
//! threads and segments of a call of 1 to 32 requests ([`Plan`]), and the requests' words in the interleaved layouts
//! their kernels read ([`lay_query`], [`lay_keys`]). Host code, behind no feature and on every platform.
//!
//! A call runs three kernels: the first pass of every request over the served columns, in segments of rows; the
//! packing product of every block's compiled matrix with every request's key words, in segments of key words; and the
//! finish, which adds a request's segments for each column (and rounds them, for an answer). Both sums go into one
//! buffer of partial sums, `[segment][request][column]`, 64 bits each: the first pass's segments first, then the
//! packing's.
//!
//! Taken from the NVIDIA benchmark (`midnight-experiments/ipir-benchmark-nvidia`, commit `88fe02c`),
//! `ipir/bench/src/fetch_host.rs`: `FetchShape::plan` with the defaults of its `Tuning` (the environment's overrides
//! and the timing are left out), and the layout `FetchShape::prepare` writes. The rest of that file is this crate's
//! already: a request is checked, digested and its answer's head written by the table ([`crate::CheckedRequest`]),
//! and a backend's answers are packed as the CPU's (`ipir_native_client::wire::encode`).

use super::ops::{Mode, KEY_WORDS};
use crate::CheckedRequest;
use ipir_sp_client::profile::{HEADER_BYTES, Q_BITS};
use rayon::prelude::*;

/// Requests one thread of the first pass or of the packing answers in a call of four requests or more; a shorter call
/// halves it until it fits (1 for a call of one request).
const GROUP: u32 = 4;
/// Adjacent table columns one thread of the first pass reads, and adjacent matrix rows one thread of the packing
/// reads, when a thread answers several requests.
const WIDTH: u32 = 4;
/// The same two widths when a thread answers one request (a call of 1).
const WIDTH_ALONE: u32 = 8;
/// Threads a launch should have at least: the first pass's segments of rows are made shorter, and the packing's
/// segments of key words more numerous, until it has.
pub const TARGET_THREADS: usize = 262_144;
/// The largest buffer of partial sums a call makes; past it, segments get longer and fewer.
pub const PARTIAL_BUDGET: usize = 256 << 20;
/// Rows a segment of the first pass may have besides the whole table, longest first: powers of two, so each divides
/// every table's rows.
const SEGMENT_ROWS: [usize; 4] = [2048, 1024, 512, 256];
/// Segments of key words the packing may have, fewest first.
const PACK_SEGMENTS: [usize; 5] = [1, 2, 4, 8, 16];
/// Bit offset of a request's key words: after the magic and the setup identifier.
const KEY_BIT: usize = HEADER_BYTES * 8;

/// How a call is laid out on the device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Plan {
    /// Requests of the call.
    pub count: usize,
    /// Requests on the device: `count` rounded up to whole groups of the wider of `gt` and `pgt` (the requests added
    /// are zeros, and their sums are never read).
    pub requests: usize,
    /// First pass: adjacent columns a thread reads (`CT`), and requests a thread answers (`GT`).
    pub ct: u32,
    pub gt: u32,
    /// Packing: adjacent matrix rows a thread reads (`IT`), and requests a thread answers.
    pub it: u32,
    pub pgt: u32,
    /// Rows a segment of the first pass (a divisor of the table's rows), and the first pass's segments.
    pub seg_rows: usize,
    pub scan_segs: usize,
    /// Segments of key words of the packing (a power of two up to 16).
    pub pack_segs: usize,
}

/// The widths of a call of `count` requests: `(ct, gt, it, pgt)`.
pub fn widths(count: usize) -> (u32, u32, u32, u32) {
    let mut g = GROUP;
    while g as usize > count && g > 1 {
        g /= 2;
    }
    let width = if g == 1 { WIDTH_ALONE } else { WIDTH };
    (width, g, width, g)
}

/// Every set of widths a call of 1 to `most` requests has, in the order of the counts that first give it: the kernel
/// variants a backend compiles when its device opens.
pub fn variants(most: usize) -> Vec<(u32, u32, u32, u32)> {
    let mut all = Vec::new();
    for count in 1..=most {
        let w = widths(count);
        if !all.contains(&w) {
            all.push(w);
        }
    }
    all
}

impl Plan {
    /// How a call of `count` requests (1 or more) on `cols` columns of a table of `rows` rows (both multiples of
    /// 2,048) is laid out: the widths of [`widths`], then the longest segment of rows that still gives the first pass
    /// [`TARGET_THREADS`] threads (256 rows when none does), the fewest segments of key words that give the packing as
    /// many (16 when none does), then segments made longer and fewer until the partial sums fit [`PARTIAL_BUDGET`].
    pub fn new(rows: usize, cols: usize, count: usize) -> Self {
        let (ct, gt, it, pgt) = widths(count);
        let widest = gt.max(pgt) as usize;
        let requests = count.div_ceil(widest) * widest;
        let scan_threads = cols / ct as usize * (requests / gt as usize);
        let mut seg_rows = std::iter::once(rows)
            .chain(SEGMENT_ROWS)
            .find(|s| scan_threads * (rows / s) >= TARGET_THREADS)
            .unwrap_or(256);
        let pack_threads = cols / it as usize * (requests / pgt as usize);
        let mut pack_segs = PACK_SEGMENTS
            .into_iter()
            .find(|s| pack_threads * s >= TARGET_THREADS)
            .unwrap_or(16);
        let bytes =
            |seg_rows: usize, pack_segs: usize| (rows / seg_rows + pack_segs) * requests * cols * 8;
        while bytes(seg_rows, pack_segs) > PARTIAL_BUDGET && (pack_segs > 1 || seg_rows < rows) {
            if pack_segs > 1 {
                pack_segs /= 2;
            }
            if seg_rows < rows {
                seg_rows = if rows.is_multiple_of(seg_rows * 2) {
                    seg_rows * 2
                } else {
                    rows
                };
            }
        }
        Plan {
            count,
            requests,
            ct,
            gt,
            it,
            pgt,
            seg_rows,
            scan_segs: rows / seg_rows,
            pack_segs,
        }
    }

    /// The first pass's segments a call of `mode` writes (none for [`Mode::Packing`]).
    pub fn scan_segments(&self, mode: Mode) -> usize {
        if mode.scans() {
            self.scan_segs
        } else {
            0
        }
    }

    /// The packing's segments a call of `mode` writes (none for [`Mode::FirstPass`]); they follow the first pass's in
    /// the buffer of partial sums, from segment [`Plan::scan_segments`].
    pub fn pack_segments(&self, mode: Mode) -> usize {
        if mode.packs() {
            self.pack_segs
        } else {
            0
        }
    }

    /// Segments of the buffer of partial sums a call of `mode` writes, which its finish adds: `[0, segments)`.
    pub fn segments(&self, mode: Mode) -> usize {
        self.scan_segments(mode) + self.pack_segments(mode)
    }

    /// The first pass's grid: (column groups, request groups, segments).
    pub fn scan_grid(&self, cols: usize) -> [usize; 3] {
        [
            cols / self.ct as usize,
            self.requests / self.gt as usize,
            self.scan_segs,
        ]
    }

    /// The packing's grid: (matrix row groups, request groups, segments).
    pub fn pack_grid(&self, cols: usize) -> [usize; 3] {
        [
            cols / self.it as usize,
            self.requests / self.pgt as usize,
            self.pack_segs,
        ]
    }

    /// Words of the query layout ([`lay_query`]) for a table of `rows` rows.
    pub fn query_words(&self, rows: usize) -> usize {
        self.requests * rows
    }

    /// Words of the key layout ([`lay_keys`]).
    pub fn key_words(&self) -> usize {
        self.requests * KEY_WORDS
    }

    /// Bytes of the buffer of partial sums of a call of `mode` on `cols` columns.
    pub fn partial_bytes(&self, cols: usize, mode: Mode) -> usize {
        self.segments(mode) * self.requests * cols * 8
    }

    /// Bytes of a call's result as the finish writes it on the device, for the call's requests: a 32-bit rounded
    /// coefficient a request and column for [`Mode::Answer`], a 64-bit sum otherwise.
    pub fn out_bytes(&self, cols: usize, mode: Mode) -> usize {
        let each = if mode == Mode::Answer { 4 } else { 8 };
        self.count * cols * each
    }

    /// Bytes a call of `mode` makes on the device for its duration: the query and key layouts it needs, the partial
    /// sums and the result.
    pub fn scratch_bytes(&self, rows: usize, cols: usize, mode: Mode) -> u64 {
        let query = if mode.scans() {
            self.query_words(rows) * 8
        } else {
            0
        };
        let keys = if mode.packs() {
            self.key_words() * 8
        } else {
            0
        };
        (query + keys + self.partial_bytes(cols, mode) + self.out_bytes(cols, mode)) as u64
    }
}

/// Lays out the query words of `requests` (each a request's [`CheckedRequest::query`]: one word a row, lifted to the
/// ring) as the first pass reads them, per group of `plan.gt` requests: word `r` of request `g` of group `group` at
/// `(group × rows + r) × gt + g`. `out` holds [`Plan::query_words`] words; those of the plan's added requests are zeros.
pub fn lay_query(plan: &Plan, rows: usize, requests: &[CheckedRequest], out: &mut [u64]) {
    lay(plan.gt as usize, rows, requests, out, |request, words| {
        words.copy_from_slice(request.query())
    });
}

/// Lays out the key words of `requests` (the 54-bit words each carries after its header, read from its bytes) as the
/// packing reads them, per group of `plan.pgt` requests: word `j` of request `g` of group `group` at
/// `(group × KEY_WORDS + j) × pgt + g`. `out` holds [`Plan::key_words`] words; those of the plan's added requests are
/// zeros.
pub fn lay_keys(plan: &Plan, requests: &[CheckedRequest], out: &mut [u64]) {
    lay(
        plan.pgt as usize,
        KEY_WORDS,
        requests,
        out,
        |request, words| {
            let bytes = request.bytes();
            for (j, word) in words.iter_mut().enumerate() {
                *word = read_bits(bytes, KEY_BIT + j * Q_BITS, Q_BITS);
            }
        },
    );
}

/// Writes `per` words of each request (`words` fills them) into `out`, interleaved per group of `width` requests.
fn lay(
    width: usize,
    per: usize,
    requests: &[CheckedRequest],
    out: &mut [u64],
    words: impl Fn(&CheckedRequest, &mut [u64]) + Sync,
) {
    out.par_chunks_mut(per * width)
        .enumerate()
        .for_each(|(group, dst)| {
            let mut own = vec![0u64; per];
            for g in 0..width {
                match requests.get(group * width + g) {
                    Some(request) => words(request, &mut own),
                    None => own.fill(0),
                }
                for (i, &word) in own.iter().enumerate() {
                    dst[i * width + g] = word;
                }
            }
        });
}

/// `bits` bits (at most 56) of `bytes` from bit `bit`, little-endian, read through one 64-bit load (the IPIR
/// benchmark's reader; the same values as `ipir_native_client::bits::read_bits`, which reads a byte at a time).
pub fn read_bits(bytes: &[u8], bit: usize, bits: usize) -> u64 {
    let at = bit >> 3;
    let word = if at + 8 <= bytes.len() {
        u64::from_le_bytes(bytes[at..at + 8].try_into().expect("8 bytes"))
    } else {
        let mut tail = [0u8; 8];
        tail[..bytes.len() - at].copy_from_slice(&bytes[at..]);
        u64::from_le_bytes(tail)
    };
    (word >> (bit & 7)) & ((1u64 << bits) - 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::MAX_BATCH;
    use ipir_sp_client::profile::{MAX_CELLS, MAX_ROWS, RING};

    /// The layouts the benchmark's Metal fetch recorded with its defaults on the Apple M4 Max
    /// (`results/m4-max-2026-11-27-report.json` at commit `88fe02c`, `sizes.<1m|10m>.fetch.metalNative.cuda.<count>.layout`):
    /// rows, columns, requests of the call, then requests on the device, `ct`, `gt`, `it`, `pgt`, segment rows, first
    /// pass segments, packing segments.
    const RECORDED: [(usize, usize, usize, [usize; 8]); 4] = [
        (4096, 12_288, 1, [1, 8, 1, 8, 1, 256, 16, 16]),
        (4096, 12_288, 32, [32, 4, 4, 4, 4, 256, 16, 16]),
        (14_336, 34_816, 1, [1, 8, 1, 8, 1, 256, 56, 16]),
        (14_336, 34_816, 32, [32, 4, 4, 4, 4, 2048, 7, 4]),
    ];

    #[test]
    fn the_plans_are_the_benchmarks_recorded_layouts() {
        for (rows, cols, count, want) in RECORDED {
            let p = Plan::new(rows, cols, count);
            assert_eq!(
                [
                    p.requests,
                    p.ct as usize,
                    p.gt as usize,
                    p.it as usize,
                    p.pgt as usize,
                    p.seg_rows,
                    p.scan_segs,
                    p.pack_segs,
                ],
                want,
                "{rows} × {cols}, a call of {count}"
            );
            assert_eq!(p.count, count);
        }
    }

    #[test]
    fn the_widths_halve_for_short_calls_and_three_variants_cover_every_call() {
        assert_eq!(widths(1), (8, 1, 8, 1));
        assert_eq!(widths(2), (4, 2, 4, 2));
        assert_eq!(widths(3), (4, 2, 4, 2));
        for count in 4..=MAX_BATCH {
            assert_eq!(widths(count), (4, 4, 4, 4), "{count}");
        }
        assert_eq!(
            variants(MAX_BATCH),
            [(8, 1, 8, 1), (4, 2, 4, 2), (4, 4, 4, 4)]
        );
        for (count, requests) in [(1, 1), (2, 2), (3, 4), (4, 4), (5, 8), (31, 32), (32, 32)] {
            assert_eq!(Plan::new(2048, RING, count).requests, requests, "{count}");
        }
    }

    #[test]
    fn every_shape_the_profile_allows_keeps_its_partial_sums_within_the_budget() {
        for rows in (RING..=MAX_ROWS).step_by(RING) {
            let widest = MAX_CELLS / rows / RING * RING;
            for cols in [RING, 4 * RING, widest / 2 / RING * RING, widest] {
                for count in 1..=MAX_BATCH {
                    let p = Plan::new(rows, cols, count);
                    assert_eq!(rows % p.seg_rows, 0, "{rows} × {cols}, {count}");
                    assert!(p.pack_segs.is_power_of_two() && p.pack_segs <= 16);
                    assert!(
                        p.partial_bytes(cols, Mode::Answer) <= PARTIAL_BUDGET,
                        "{rows} × {cols}, a call of {count}: {} bytes",
                        p.partial_bytes(cols, Mode::Answer)
                    );
                    // The first pass adds at most 32,768 rows a segment, and every index fits 32 bits.
                    assert!(p.seg_rows <= MAX_ROWS);
                    assert!(p.partial_bytes(cols, Mode::Answer) / 4 <= u32::MAX as usize);
                }
            }
        }
    }

    #[test]
    fn a_mode_writes_only_its_own_segments() {
        let p = Plan::new(4096, 12_288, 32);
        assert_eq!((p.segments(Mode::Answer), p.segments(Mode::Sums)), (32, 32));
        assert_eq!(
            (
                p.scan_segments(Mode::FirstPass),
                p.pack_segments(Mode::FirstPass)
            ),
            (16, 0)
        );
        assert_eq!(
            (
                p.scan_segments(Mode::Packing),
                p.pack_segments(Mode::Packing)
            ),
            (0, 16)
        );
        assert_eq!(p.out_bytes(12_288, Mode::Answer), 32 * 12_288 * 4);
        assert_eq!(p.out_bytes(12_288, Mode::Packing), 32 * 12_288 * 8);
        assert_eq!(
            p.scratch_bytes(4096, 12_288, Mode::Packing),
            (32 * KEY_WORDS * 8 + 16 * 32 * 12_288 * 8 + 32 * 12_288 * 8) as u64
        );
    }

    #[test]
    fn the_word_reader_reads_as_the_clients_bit_reader() {
        let bytes: Vec<u8> = (0..1000u32)
            .map(|i| (i.wrapping_mul(0x9e37_79b9) >> 13) as u8)
            .collect();
        for bits in [22, 49, 54, 56] {
            for bit in (0..(bytes.len() * 8 - bits)).step_by(37) {
                assert_eq!(
                    read_bits(&bytes, bit, bits),
                    ipir_native_client::bits::read_bits(&bytes, bit, bits),
                    "{bits} bits at {bit}"
                );
            }
        }
    }
}

//! Native client protocol re-exports and the IPIR database evaluator.

use ipir_native_client::wire::{decode, down, encode, packed_len, up};
pub use ipir_native_client::{
    NativePreparedPublished, NativeProfile, NativePublicSetup, NativePublished, NativeRequest,
};
use rayon::prelude::*;
use reinspiring::{
    lift_ntt::LiftContext,
    native::{NativeKeys, NativePreprocessed},
    ReinspiringError,
};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

/// Disjoint timing stages for the complete server response.
#[derive(Debug, Default)]
pub struct NativeTiming {
    /// Parsing and query expansion.
    pub deserialize: Duration,
    /// Database matrix-vector product.
    pub matrix_vector: Duration,
    /// All output packing blocks.
    pub packing: Duration,
    /// Modulus switching and encoding.
    pub serialization: Duration,
}

/// Offline build durations. Hint and packing are summed over output blocks
/// (block-seconds, comparable across concurrency); layout and total are wall time.
#[derive(Clone, Copy, Debug, Default)]
pub struct NativeOfflineTiming {
    /// Database-by-query-mask hint construction, summed over blocks.
    pub hints: Duration,
    /// Packing preprocessing (mask trace and matrix compilation), summed over blocks.
    pub packing: Duration,
    /// Conversion of the database into scan tiles.
    pub layout: Duration,
    /// Complete build.
    pub total: Duration,
}

/// Database entries retained in their storage width. 8-bit plaintexts may use
/// one byte per entry; wider plaintexts always use u16.
enum NativeDatabase {
    U16(Vec<u16>),
    U8(Vec<u8>),
}

/// Plaintext word types the server can store and scan.
trait DatabaseEntry: Copy + Send + Sync + Into<u64> + Into<i128> {
    fn interleave(band: &mut [Self], rows: usize);
    fn wrap(db: Vec<Self>) -> NativeDatabase;
}
impl DatabaseEntry for u16 {
    fn interleave(band: &mut [Self], rows: usize) {
        reinspiring::native_kernel::PreparedU16Query::interleave_columns(band, rows)
    }
    fn wrap(db: Vec<Self>) -> NativeDatabase {
        NativeDatabase::U16(db)
    }
}
impl DatabaseEntry for u8 {
    fn interleave(band: &mut [Self], rows: usize) {
        reinspiring::native_kernel::PreparedU16Query::interleave_u8_columns(band, rows)
    }
    fn wrap(db: Vec<Self>) -> NativeDatabase {
        NativeDatabase::U8(db)
    }
}

/// Immutable database and compiled public preprocessing. Supported SIMD hosts
/// retain byte-plane tiles; other hosts retain the column-major input layout.
pub struct NativeServer {
    setup: NativePublicSetup,
    db: NativeDatabase,
    interleaved: bool,
    pre: Vec<NativePreprocessed>,
    offline: NativeOfflineTiming,
}
/// Offline public bounds for one response block. These are certificate inputs,
/// not a claim of a particular failure probability.
pub struct NativeBlockNoise {
    /// Compiled packing weights, combining reused secret coefficients.
    pub packing: reinspiring::noise::NativeNoiseAnalysis,
    /// Envelope of database weights on independent query-error samples.
    pub query: reinspiring::noise::WeightNorms,
}
impl NativeServer {
    /// Screen counterfactual gadgets on a selected public output block.
    /// Results are offline bounds, never executable profiles or certificates.
    pub fn screen_gadgets(
        setup: &NativePublicSetup,
        db: &[u16],
        block: usize,
        mut emit: impl FnMut([u32; 2], NativeBlockNoise),
    ) -> Result<(), ReinspiringError> {
        let p = setup.profile();
        let d = p.packing().d();
        if db.len() != p.rows() * p.cols()
            || db.iter().any(|&x| x as u64 >= p.packing().p())
            || block >= p.cols() / d
        {
            return Err(err("invalid research snapshot"));
        }
        let lift = LiftContext::new(d, p.packing().q())?;
        let polys = lift.prepare_public_dot(
            setup.query_masks(),
            (p.packing().p() - 1).min(p.packing().q() / 2),
        )?;
        let masks = (block * d..(block + 1) * d)
            .into_par_iter()
            .map(|col| {
                let words = db[col * p.rows()..(col + 1) * p.rows()]
                    .chunks_exact(d)
                    .map(|p| p.iter().map(|&x| x as u64).collect())
                    .collect::<Vec<_>>();
                lift.public_dot(&polys, &words)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let query = db[block * d * p.rows()..(block + 1) * d * p.rows()]
            .chunks_exact(p.rows())
            .map(|col| reinspiring::noise::WeightNorms::measure(col.iter().map(|&x| x as i128)))
            .fold(
                reinspiring::noise::WeightNorms::default(),
                reinspiring::noise::WeightNorms::envelope,
            );
        for a in 16..=22 {
            for b in 16..=22 {
                emit(
                    [a, b],
                    NativeBlockNoise {
                        packing: NativePreprocessed::screen_gadget(
                            setup.packing_setup(),
                            &masks,
                            [a, b],
                        )?,
                        query,
                    },
                );
            }
        }
        Ok(())
    }

    /// Build all public preprocessing; the database must contain canonical Z_p values.
    /// Process output blocks sequentially to bound peak scratch memory.
    pub fn build(setup: NativePublicSetup, db: Vec<u16>) -> Result<Self, ReinspiringError> {
        Self::build_with_concurrency(setup, db, 1)
    }
    /// Build with at most `concurrent_blocks` output blocks in flight. Each
    /// block also uses the current Rayon pool. Larger batches trade peak
    /// scratch memory for throughput; zero is rejected before any work.
    pub fn build_with_concurrency(
        setup: NativePublicSetup,
        db: Vec<u16>,
        concurrent_blocks: usize,
    ) -> Result<Self, ReinspiringError> {
        Self::require_u16(&setup)?;
        Self::build_internal(setup, db, concurrent_blocks, false).map(|(server, _)| server)
    }
    /// Build with snapshot-specific noise statistics. Analyze blocks serially to
    /// limit scratch memory; no statistics or secret state enter the online path.
    pub fn build_analyzed(
        setup: NativePublicSetup,
        db: Vec<u16>,
    ) -> Result<(Self, Vec<NativeBlockNoise>), ReinspiringError> {
        Self::require_u16(&setup)?;
        Self::build_internal(setup, db, 1, true)
    }
    /// Build an 8-bit database stored one byte per entry (p <= 2^8). Same
    /// arithmetic, setup and responses as the u16 builder for the same entries;
    /// it halves database memory and scans one byte plane.
    pub fn build_u8_with_concurrency(
        setup: NativePublicSetup,
        db: Vec<u8>,
        concurrent_blocks: usize,
    ) -> Result<Self, ReinspiringError> {
        Self::require_u8(&setup)?;
        Self::build_internal(setup, db, concurrent_blocks, false).map(|(server, _)| server)
    }
    /// 8-bit storage with snapshot-specific noise statistics.
    pub fn build_u8_analyzed(
        setup: NativePublicSetup,
        db: Vec<u8>,
    ) -> Result<(Self, Vec<NativeBlockNoise>), ReinspiringError> {
        Self::require_u8(&setup)?;
        Self::build_internal(setup, db, 1, true)
    }
    /// The profile admits 2^31 entries at p <= 2^8 because 8-bit storage
    /// holds one byte per entry; two-byte storage keeps the 2^30 (2 GiB) limit.
    fn require_u16(setup: &NativePublicSetup) -> Result<(), ReinspiringError> {
        if setup.profile().rows() * setup.profile().cols() > 1 << 30 {
            return Err(err(
                "more than 2^30 entries require 8-bit storage (build_u8_*)",
            ));
        }
        Ok(())
    }
    fn require_u8(setup: &NativePublicSetup) -> Result<(), ReinspiringError> {
        if setup.profile().packing().p() > 256 {
            return Err(err("8-bit storage requires p <= 2^8"));
        }
        Ok(())
    }
    fn build_internal<T: DatabaseEntry>(
        setup: NativePublicSetup,
        mut db: Vec<T>,
        concurrent_blocks: usize,
        analyze: bool,
    ) -> Result<(Self, Vec<NativeBlockNoise>), ReinspiringError> {
        let total_start = Instant::now();
        if concurrent_blocks == 0 {
            return Err(err("zero preprocessing concurrency"));
        }
        let p = setup.profile();
        let d = p.packing().d();
        let q = p.packing().q();
        if db.len() != p.rows() * p.cols()
            || db.iter().any(|&x| Into::<u64>::into(x) >= p.packing().p())
        {
            return Err(err("database shape or plaintext range mismatch"));
        }
        let mut offline = NativeOfflineTiming::default();
        let lift = LiftContext::new(d, q)?;
        let public_polys =
            lift.prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))?;
        let mut pre = Vec::with_capacity(p.cols() / d);
        let mut analyses = Vec::new();
        for start in (0..p.cols() / d).step_by(concurrent_blocks) {
            let end = start.saturating_add(concurrent_blocks).min(p.cols() / d);
            let batch: Result<Vec<_>, _> = (start..end)
                .into_par_iter()
                .map(|block| {
                    let hint_start = Instant::now();
                    let masks: Result<Vec<_>, _> = (block * d..(block + 1) * d)
                        .into_par_iter()
                        .map(|col| {
                            let coeffs: Vec<Vec<u64>> = db[col * p.rows()..(col + 1) * p.rows()]
                                .chunks_exact(d)
                                .map(|poly| poly.iter().map(|&x| x.into()).collect())
                                .collect();
                            lift.public_dot(&public_polys, &coeffs)
                        })
                        .collect();
                    let masks = masks?;
                    let hint = hint_start.elapsed();
                    let pack_start = Instant::now();
                    let timed = |(pre, analysis)| (pre, analysis, hint, pack_start.elapsed());
                    if analyze {
                        let (pre, mut packing) = if p.is_two_mask() {
                            NativePreprocessed::build_two_mask_analyzed_with_screens(
                                setup.packing_setup(),
                                &masks,
                                p.public_mask_screens(),
                            )?
                        } else {
                            NativePreprocessed::build_analyzed(setup.packing_setup(), &masks)?
                        };
                        // 54 is lossless: the analysis weights already apply.
                        if p.published_mask_bits() != 64 && p.published_mask_bits() != 54 {
                            packing.weights = packing
                                .public_mask_screens
                                .iter()
                                .find(|(bits, _)| *bits as usize == p.published_mask_bits())
                                .ok_or_else(|| err("missing rounded-mask noise analysis"))?
                                .1;
                        }
                        let query = db[block * d * p.rows()..(block + 1) * d * p.rows()]
                            .chunks_exact(p.rows())
                            .map(|col| {
                                reinspiring::noise::WeightNorms::measure(
                                    col.iter().map(|&x| Into::<i128>::into(x)),
                                )
                            })
                            .fold(reinspiring::noise::WeightNorms::default(), |a, b| {
                                a.envelope(b)
                            });
                        Ok(timed((pre, Some(NativeBlockNoise { packing, query }))))
                    } else {
                        (if p.is_two_mask() {
                            NativePreprocessed::build_two_mask(setup.packing_setup(), &masks)
                        } else {
                            NativePreprocessed::build(setup.packing_setup(), &masks)
                        })
                        .map(|pre| timed((pre, None)))
                    }
                })
                .collect();
            for (block, analysis, hint, packing) in batch? {
                pre.push(block);
                offline.hints += hint;
                offline.packing += packing;
                if let Some(analysis) = analysis {
                    analyses.push(analysis);
                }
            }
        }
        let layout_start = Instant::now();
        let interleaved = p.rows() % 4 == 0
            && p.cols() % 16 == 0
            && reinspiring::native_kernel::PreparedU16Query::supports_interleaved();
        if interleaved {
            db.par_chunks_mut(p.rows() * 16)
                .for_each(|band| T::interleave(band, p.rows()));
        }
        offline.layout = layout_start.elapsed();
        offline.total = total_start.elapsed();
        Ok((
            Self {
                setup,
                db: T::wrap(db),
                interleaved,
                pre,
                offline,
            },
            analyses,
        ))
    }
    /// Bytes retained for database entries (1 per entry for 8-bit storage, else 2).
    pub fn database_bytes(&self) -> usize {
        match &self.db {
            NativeDatabase::U16(x) => x.len() * 2,
            NativeDatabase::U8(x) => x.len(),
        }
    }
    /// Whether entries are stored one byte each.
    pub fn is_u8_storage(&self) -> bool {
        matches!(self.db, NativeDatabase::U8(_))
    }
    /// Storage width chosen for each output block's compiled packing matrix.
    pub fn matrix_storage(&self) -> Vec<reinspiring::native_matrix::NativeMatrixStorage> {
        self.pre.iter().map(|p| p.matrix_storage()).collect()
    }
    /// Signed width of each block's compiled matrix entries. Diagnostic: scans
    /// every retained matrix once.
    pub fn matrix_magnitude_bits(&self) -> Vec<u32> {
        self.pre.iter().map(|p| p.matrix_magnitude_bits()).collect()
    }
    /// Offline build durations.
    pub fn offline_timing(&self) -> NativeOfflineTiming {
        self.offline
    }
    /// Publish setup-bound c1 rows.
    pub fn published(&self) -> NativePublished {
        NativePublished::from_masks(
            &self.setup,
            self.pre.iter().map(|block| block.mask().to_vec()).collect(),
            self.setup.profile().is_two_mask().then(|| {
                self.pre
                    .iter()
                    .map(|block| block.other_mask().unwrap().to_vec())
                    .collect()
            }),
        )
        .expect("server preprocessing produces canonical masks for its setup")
    }

    /// Public setup for clients; reconstructible from its seed and snapshot ID.
    pub fn setup(&self) -> &NativePublicSetup {
        &self.setup
    }
    /// Retained compiled coefficient bytes, excluding database and NTT tables.
    pub fn coefficient_bytes(&self) -> usize {
        self.pre.iter().map(|p| p.coefficient_bytes()).sum()
    }
    /// Parse, execute, and serialize a complete versioned response.
    pub fn respond(&self, bytes: &[u8]) -> Result<(Vec<u8>, NativeTiming), ReinspiringError> {
        let p = self.setup.profile();
        let q = p.packing().q();
        let d = p.packing().d();
        let start = Instant::now();
        let half = p.packing().ell() * d;
        let kg_len = packed_len(half, q.trailing_zeros() as usize);
        let keys_len = if p.is_two_mask() {
            kg_len
        } else if p.request_magic() == b"RNQ1" {
            packed_len(2 * half, p.kh_bits())
        } else {
            kg_len + packed_len(half, p.kh_bits())
        };
        if bytes.len() != 36 + keys_len + packed_len(p.rows(), p.query_bits())
            || &bytes[..4] != p.request_magic()
            || bytes[4..36] != self.setup.id()
        {
            return Err(err("request/profile/setup mismatch"));
        }
        let words = if p.is_two_mask() {
            decode(&bytes[36..36 + keys_len], half, q.trailing_zeros() as usize)?
        } else if p.request_magic() == b"RNQ1" {
            decode(&bytes[36..36 + keys_len], 2 * half, p.kh_bits())?
        } else {
            let mut words = decode(&bytes[36..36 + kg_len], half, q.trailing_zeros() as usize)?;
            words.extend(up(
                &decode(&bytes[36 + kg_len..36 + keys_len], half, p.kh_bits())?,
                q,
                p.kh_bits(),
            ));
            words
        };
        let keys = if p.is_two_mask() {
            NativeKeys::from_kg_words(self.setup.packing_setup(), &words)?
        } else {
            NativeKeys::from_words(self.setup.packing_setup(), &words)?
        };
        let query = up(
            &decode(&bytes[36 + keys_len..], p.rows(), p.query_bits())?,
            q,
            p.query_bits(),
        );
        let prepared_query = reinspiring::native_kernel::PreparedU16Query::new(&query, q)?;
        let deserialize = start.elapsed();
        let t = Instant::now();
        let mut intermediate = vec![0; p.cols()];
        match (&self.db, self.interleaved) {
            (NativeDatabase::U16(db), true) => intermediate
                .par_chunks_mut(16)
                .zip(db.par_chunks(p.rows() * 16))
                .for_each(|(out, db)| prepared_query.multiply_interleaved(db, out)),
            (NativeDatabase::U16(db), false) => intermediate
                .par_iter_mut()
                .zip(db.par_chunks_exact(p.rows()))
                .for_each(|(out, col)| *out = prepared_query.dot(col)),
            (NativeDatabase::U8(db), true) => intermediate
                .par_chunks_mut(16)
                .zip(db.par_chunks(p.rows() * 16))
                .for_each(|(out, db)| prepared_query.multiply_interleaved_u8(db, out)),
            (NativeDatabase::U8(db), false) => intermediate
                .par_iter_mut()
                .zip(db.par_chunks_exact(p.rows()))
                .for_each(|(out, col)| *out = prepared_query.dot_u8(col)),
        }
        let matrix_vector = t.elapsed();
        let t = Instant::now();
        let prepared_keys = self.pre[0].prepare_keys(&keys)?;
        let bodies: Result<Vec<Vec<u64>>, _> = self
            .pre
            .par_iter()
            .zip(intermediate.par_chunks_exact(d))
            .map(|(pre, b)| -> Result<Vec<u64>, ReinspiringError> {
                let pending = pre.prepare_pack(&prepared_keys)?;
                if p.is_two_mask() {
                    Ok(pending.finish_two_mask(b)?.rows().2.to_vec())
                } else {
                    Ok(pending.finish(b)?.rows().1.to_vec())
                }
            })
            .collect();
        let bodies = bodies?;
        let packing = t.elapsed();
        let t = Instant::now();
        let bodies: Vec<_> = bodies.into_iter().flatten().collect();
        let mut out = if p.is_two_mask() {
            b"RNR2".to_vec()
        } else {
            b"RNR1".to_vec()
        };
        out.extend(self.setup.id());
        out.extend(Sha256::digest(bytes));
        out.extend(encode(
            &down(&bodies, q, p.response_bits()),
            p.response_bits(),
        ));
        Ok((
            out,
            NativeTiming {
                deserialize,
                matrix_vector,
                packing,
                serialization: t.elapsed(),
            },
        ))
    }
}

/// UmbraDB patch 0003: one column block of a table, compiled alone by [`NativeServer::compile_block`]: its cells,
/// column-major, and its packing state, for the setup identifier and the row count it was compiled for.
///
/// A block's hints read only its own columns and the setup's query polynomials, and its packing state only its hints
/// and the packing setup; neither the block's position nor the table's width enters, except through the setup
/// identifier. With a setup that does not hash the column count
/// ([`NativePublicSetup::new_without_columns`]), the identifier is the same at every width, so one compiled block goes
/// into a table of any width ([`NativeServer::from_blocks`], [`NativeServer::replace_block`],
/// [`NativeServer::push_block`]) and gives the bytes a whole build of that table gives.
pub struct NativeServerBlock {
    id: [u8; 32],
    rows: usize,
    cells: Vec<u16>,
    pre: NativePreprocessed,
    offline: NativeOfflineTiming,
}

impl NativeServerBlock {
    /// The setup identifier the block was compiled for.
    pub fn setup_id(&self) -> [u8; 32] {
        self.id
    }
    /// Rows of the block.
    pub fn rows(&self) -> usize {
        self.rows
    }
    /// The block's compile: hints, packing (mask trace and matrix compilation) and the whole compile, wall time. Its
    /// layout is zero: the cells are re-tiled when the block goes into a table.
    pub fn offline_timing(&self) -> NativeOfflineTiming {
        self.offline
    }
    /// The block's packing state, read only, so a program can compare compiles word for word. Not part of the API:
    /// compiled for the crate's tests and with the feature `checks` only.
    #[cfg(any(test, feature = "checks"))]
    #[doc(hidden)]
    pub fn preprocessed(&self) -> &NativePreprocessed {
        &self.pre
    }
}

/// UmbraDB patch 0003: compile one column block alone, and put separately compiled blocks into a table, by the calls
/// [`NativeServer::build_with_concurrency`] makes for each block. Nothing it computes changes.
impl NativeServer {
    /// The hints of one column block: for each of its `d` columns, the column's `rows / d` polynomials dotted with the
    /// setup's query polynomials (`LiftContext::public_dot`), `d` words each. `cells` holds the block's `rows * d`
    /// canonical plaintexts, column-major (`cells[col * rows + row]`).
    pub fn block_hints(
        setup: &NativePublicSetup,
        cells: &[u16],
    ) -> Result<Vec<Vec<u64>>, ReinspiringError> {
        Self::check_block(setup, cells)?;
        let (lift, public_polys) = Self::hint_context(setup)?;
        Self::hints_of(setup, &lift, &public_polys, cells)
    }

    /// Compile one column block alone: its hints, then its packing state
    /// (`NativePreprocessed::build_two_mask`, or `build` for a one-mask profile). `cells` holds the block's
    /// `rows * d` canonical plaintexts, column-major. The block keeps them and the setup identifier.
    pub fn compile_block(
        setup: &NativePublicSetup,
        cells: Vec<u16>,
    ) -> Result<NativeServerBlock, ReinspiringError> {
        let total_start = Instant::now();
        Self::check_block(setup, &cells)?;
        let p = setup.profile();
        let (lift, public_polys) = Self::hint_context(setup)?;
        let hint_start = Instant::now();
        let masks = Self::hints_of(setup, &lift, &public_polys, &cells)?;
        let hints = hint_start.elapsed();
        let pack_start = Instant::now();
        let pre = if p.is_two_mask() {
            NativePreprocessed::build_two_mask(setup.packing_setup(), &masks)?
        } else {
            NativePreprocessed::build(setup.packing_setup(), &masks)?
        };
        let packing = pack_start.elapsed();
        Ok(NativeServerBlock {
            id: setup.id(),
            rows: p.rows(),
            cells,
            pre,
            offline: NativeOfflineTiming {
                hints,
                packing,
                layout: Duration::ZERO,
                total: total_start.elapsed(),
            },
        })
    }

    /// A table from separately compiled column blocks, in order. The setup's width must be `blocks.len()` blocks, and
    /// every block compiled for a setup with this identifier and row count. The cells are put together and re-tiled
    /// as [`NativeServer::build_with_concurrency`] does, so the table answers as a whole build of the same cells
    /// does. Its offline timing sums the blocks' compiles and adds the assembly.
    pub fn from_blocks(
        setup: NativePublicSetup,
        blocks: Vec<NativeServerBlock>,
    ) -> Result<Self, ReinspiringError> {
        let start = Instant::now();
        Self::require_u16(&setup)?;
        let p = setup.profile();
        let d = p.packing().d();
        if blocks.is_empty() || blocks.len().checked_mul(d) != Some(p.cols()) {
            return Err(err("column block count does not match the setup's columns"));
        }
        for block in &blocks {
            Self::check_member(&setup, block)?;
        }
        let mut offline = NativeOfflineTiming::default();
        let mut db = Vec::with_capacity(p.rows() * p.cols());
        let mut pre = Vec::with_capacity(blocks.len());
        for block in blocks {
            db.extend_from_slice(&block.cells);
            offline.hints += block.offline.hints;
            offline.packing += block.offline.packing;
            offline.total += block.offline.total;
            pre.push(block.pre);
        }
        let layout_start = Instant::now();
        let interleaved = Self::interleaves(p);
        if interleaved {
            db.par_chunks_mut(p.rows() * 16)
                .for_each(|band| <u16 as DatabaseEntry>::interleave(band, p.rows()));
        }
        offline.layout = layout_start.elapsed();
        offline.total += start.elapsed();
        Ok(Self {
            setup,
            db: NativeDatabase::U16(db),
            interleaved,
            pre,
            offline,
        })
    }

    /// Replaces column block `index` with a block compiled for this table's setup identifier and row count; the
    /// other blocks' cells and packing state are not touched. The offline timing adds the block's compile.
    pub fn replace_block(
        &mut self,
        index: usize,
        block: NativeServerBlock,
    ) -> Result<(), ReinspiringError> {
        let start = Instant::now();
        let (rows, d) = (
            self.setup.profile().rows(),
            self.setup.profile().packing().d(),
        );
        if index >= self.pre.len() {
            return Err(err("column block index out of range"));
        }
        Self::check_member(&self.setup, &block)?;
        if self.interleaved && d % 16 != 0 {
            return Err(err("re-tiled column blocks must be whole 16-column bands"));
        }
        let NativeDatabase::U16(db) = &mut self.db else {
            return Err(err("column blocks hold 16-bit cells"));
        };
        let region = &mut db[index * d * rows..(index + 1) * d * rows];
        region.copy_from_slice(&block.cells);
        let layout_start = Instant::now();
        if self.interleaved {
            region
                .par_chunks_mut(rows * 16)
                .for_each(|band| <u16 as DatabaseEntry>::interleave(band, rows));
        }
        self.pre[index] = block.pre;
        self.offline.hints += block.offline.hints;
        self.offline.packing += block.offline.packing;
        self.offline.layout += layout_start.elapsed();
        self.offline.total += block.offline.total + start.elapsed();
        Ok(())
    }

    /// Adds one column block at the end. `setup` is the wider table's: the same identifier and row count, one block
    /// more. Only a setup that does not hash the column count keeps its identifier across widths
    /// ([`NativePublicSetup::new_without_columns`]); with any other the call is refused, because the blocks the table
    /// has would no longer match the setup. The offline timing adds the block's compile.
    pub fn push_block(
        &mut self,
        setup: NativePublicSetup,
        block: NativeServerBlock,
    ) -> Result<(), ReinspiringError> {
        let start = Instant::now();
        let (rows, d) = (
            self.setup.profile().rows(),
            self.setup.profile().packing().d(),
        );
        if setup.id() != self.setup.id()
            || setup.profile().rows() != rows
            || setup.profile().cols() != self.setup.profile().cols() + d
        {
            return Err(err(
                "the wider setup must keep the setup identifier and add one column block",
            ));
        }
        Self::require_u16(&setup)?;
        Self::check_member(&setup, &block)?;
        let interleaved = Self::interleaves(setup.profile());
        if interleaved != self.interleaved || (interleaved && d % 16 != 0) {
            return Err(err("re-tiled column blocks must be whole 16-column bands"));
        }
        let NativeDatabase::U16(db) = &mut self.db else {
            return Err(err("column blocks hold 16-bit cells"));
        };
        let old = db.len();
        db.extend_from_slice(&block.cells);
        let layout_start = Instant::now();
        if interleaved {
            db[old..]
                .par_chunks_mut(rows * 16)
                .for_each(|band| <u16 as DatabaseEntry>::interleave(band, rows));
        }
        self.pre.push(block.pre);
        self.setup = setup;
        self.offline.hints += block.offline.hints;
        self.offline.packing += block.offline.packing;
        self.offline.layout += layout_start.elapsed();
        self.offline.total += block.offline.total + start.elapsed();
        Ok(())
    }

    /// Each column block's packing state, in order, read only, so a program can compare tables word for word. Not
    /// part of the API.
    #[doc(hidden)]
    pub fn preprocessed(&self) -> &[NativePreprocessed] {
        &self.pre
    }

    /// The cells as stored (column-major, or re-tiled where the host's scan uses tiles), for 16-bit storage; read
    /// only, so a program can compare tables. Not part of the API: compiled for the crate's tests and with the feature
    /// `checks` only.
    #[cfg(any(test, feature = "checks"))]
    #[doc(hidden)]
    pub fn stored_cells(&self) -> Option<&[u16]> {
        match &self.db {
            NativeDatabase::U16(x) => Some(x),
            NativeDatabase::U8(_) => None,
        }
    }

    // The block's shape and plaintext range, as `build_internal` checks the whole table's.
    fn check_block(setup: &NativePublicSetup, cells: &[u16]) -> Result<(), ReinspiringError> {
        let p = setup.profile();
        if cells.len() != p.rows() * p.packing().d()
            || cells.iter().any(|&x| u64::from(x) >= p.packing().p())
        {
            return Err(err("column block shape or plaintext range mismatch"));
        }
        Ok(())
    }

    // The block was compiled for this setup's identifier and row count.
    fn check_member(
        setup: &NativePublicSetup,
        block: &NativeServerBlock,
    ) -> Result<(), ReinspiringError> {
        if block.id != setup.id() || block.rows != setup.profile().rows() {
            return Err(err("column block compiled for another setup"));
        }
        Ok(())
    }

    // The lift context and the prepared query polynomials, as `build_internal` makes them.
    fn hint_context(
        setup: &NativePublicSetup,
    ) -> Result<(LiftContext, reinspiring::lift_ntt::PreparedPublicDot), ReinspiringError> {
        let p = setup.profile();
        let (d, q) = (p.packing().d(), p.packing().q());
        let lift = LiftContext::new(d, q)?;
        let public_polys =
            lift.prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))?;
        Ok((lift, public_polys))
    }

    // One hint a column of the block, as `build_internal` computes them.
    fn hints_of(
        setup: &NativePublicSetup,
        lift: &LiftContext,
        public_polys: &reinspiring::lift_ntt::PreparedPublicDot,
        cells: &[u16],
    ) -> Result<Vec<Vec<u64>>, ReinspiringError> {
        let p = setup.profile();
        let d = p.packing().d();
        (0..d)
            .into_par_iter()
            .map(|col| {
                let coeffs: Vec<Vec<u64>> = cells[col * p.rows()..(col + 1) * p.rows()]
                    .chunks_exact(d)
                    .map(|poly| poly.iter().map(|&x| x.into()).collect())
                    .collect();
                lift.public_dot(public_polys, &coeffs)
            })
            .collect()
    }

    // Whether a table of this profile is re-tiled for the host's scan, as `build_internal` decides. The patch's tests
    // can force either layout on any host, so the re-tiling below runs where the host would not pick it.
    fn interleaves(p: &NativeProfile) -> bool {
        #[cfg(test)]
        let tiles = compile_one_block_tests::FORCED_LAYOUT
            .get()
            .unwrap_or_else(reinspiring::native_kernel::PreparedU16Query::supports_interleaved);
        #[cfg(not(test))]
        let tiles = reinspiring::native_kernel::PreparedU16Query::supports_interleaved();
        p.rows().is_multiple_of(4) && p.cols().is_multiple_of(16) && tiles
    }
}

fn err(s: &str) -> ReinspiringError {
    ReinspiringError::InvalidParams(s.into())
}

#[cfg(test)]
mod compile_one_block_tests {
    // UmbraDB patch 0003: a table compiled block by block equals one compiled whole.
    use super::*;
    use reinspiring::native::{NativeParams, SecretDistribution};
    use std::cell::Cell;

    thread_local! {
        // The scan layout `NativeServer::interleaves` gives on this test's thread: forced, or the host's (`None`).
        pub(super) static FORCED_LAYOUT: Cell<Option<bool>> = const { Cell::new(None) };
    }

    fn profile(cols: usize) -> NativeProfile {
        let pack = NativeParams::new(16, 54, 16, 19, 2, SecretDistribution::Gaussian).unwrap();
        NativeProfile::new(pack, 32, cols).unwrap()
    }

    fn cells(cols: usize, salt: u64) -> Vec<u16> {
        (0..32 * cols as u64)
            .map(|i| (i.wrapping_mul(0x9e37_79b9_7f4a_7c15).wrapping_add(salt) >> 48) as u16)
            .collect()
    }

    fn assert_same(a: &NativeServer, b: &NativeServer) {
        assert_eq!(a.setup().id(), b.setup().id());
        assert_eq!(a.stored_cells(), b.stored_cells());
        assert_eq!(a.published().to_bytes(), b.published().to_bytes());
        assert_eq!(a.preprocessed().len(), b.preprocessed().len());
        for (x, y) in a.preprocessed().iter().zip(b.preprocessed()) {
            assert_eq!(x.mask(), y.mask());
            assert_eq!(x.other_mask(), y.other_mask());
            assert_eq!(x.matrix_storage(), y.matrix_storage());
            assert_eq!(x.matrix().to_compiled().data, y.matrix().to_compiled().data);
        }
    }

    #[test]
    fn blocks_compiled_alone_equal_a_whole_build() {
        let (blocks, d, rows) = (3, 16, 32);
        let all = cells(blocks * d, 1);
        let whole = NativeServer::build(
            NativePublicSetup::new_without_columns(profile(blocks * d), [3; 32], [5; 32]),
            all.clone(),
        )
        .unwrap();
        let one = NativePublicSetup::new_without_columns(profile(d), [3; 32], [5; 32]);
        let compiled: Vec<_> = all
            .chunks_exact(d * rows)
            .map(|c| NativeServer::compile_block(&one, c.to_vec()).unwrap())
            .collect();
        assert_eq!(
            NativeServer::block_hints(&one, &all[..d * rows])
                .unwrap()
                .len(),
            d
        );
        let wide = NativePublicSetup::new_without_columns(profile(blocks * d), [3; 32], [5; 32]);
        let assembled = NativeServer::from_blocks(wide, compiled).unwrap();
        assert_same(&assembled, &whole);

        // Replace the middle block with other cells: equal to a whole build of the changed cells.
        let mut changed = all.clone();
        let other = cells(d, 9);
        changed[d * rows..2 * d * rows].copy_from_slice(&other);
        let mut table = assembled;
        table
            .replace_block(1, NativeServer::compile_block(&one, other).unwrap())
            .unwrap();
        let rebuilt = NativeServer::build(
            NativePublicSetup::new_without_columns(profile(blocks * d), [3; 32], [5; 32]),
            changed.clone(),
        )
        .unwrap();
        assert_same(&table, &rebuilt);

        // Grow by one block: equal to a whole build of four blocks.
        let extra = cells(d, 17);
        let wider = NativePublicSetup::new_without_columns(profile(4 * d), [3; 32], [5; 32]);
        table
            .push_block(
                wider,
                NativeServer::compile_block(&one, extra.clone()).unwrap(),
            )
            .unwrap();
        changed.extend_from_slice(&extra);
        let grown = NativeServer::build(
            NativePublicSetup::new_without_columns(profile(4 * d), [3; 32], [5; 32]),
            changed,
        )
        .unwrap();
        assert_same(&table, &grown);
    }

    #[test]
    fn blocks_of_another_setup_are_refused() {
        let d = 16;
        let one = NativePublicSetup::new_without_columns(profile(d), [3; 32], [5; 32]);
        let block = || NativeServer::compile_block(&one, cells(d, 2)).unwrap();
        // A setup that hashes the column count has another identifier.
        let bound = NativePublicSetup::new(profile(2 * d), [3; 32], [5; 32]);
        assert!(NativeServer::from_blocks(bound, vec![block(), block()]).is_err());
        // The block count must match the width.
        let wide = NativePublicSetup::new_without_columns(profile(2 * d), [3; 32], [5; 32]);
        assert!(NativeServer::from_blocks(wide, vec![block()]).is_err());
        // A table of `new` setups cannot grow: the wider setup's identifier differs.
        let narrow = NativePublicSetup::new(profile(d), [3; 32], [5; 32]);
        let own = NativeServer::compile_block(&narrow, cells(d, 2)).unwrap();
        let mut table = NativeServer::from_blocks(narrow, vec![own]).unwrap();
        let wider = NativePublicSetup::new(profile(2 * d), [3; 32], [5; 32]);
        let more = NativeServer::compile_block(&wider, cells(d, 3)).unwrap();
        assert!(table.push_block(wider, more).is_err());
        // Out of range, wrong shape, plaintext out of range.
        assert!(table.replace_block(1, block()).is_err());
        assert!(NativeServer::compile_block(&one, cells(d, 2)[1..].to_vec()).is_err());
        let narrow = NativePublicSetup::new_without_columns(
            NativeProfile::new(
                NativeParams::new(16, 54, 8, 19, 2, SecretDistribution::Gaussian).unwrap(),
                32,
                d,
            )
            .unwrap(),
            [3; 32],
            [5; 32],
        );
        assert!(NativeServer::compile_block(&narrow, vec![256; 32 * d]).is_err());
    }

    // A whole build whose cells are laid out again in the layout asked for, whatever the host picked: its packing
    // state does not depend on the layout.
    fn whole_in_layout(blocks: usize, all: &[u16], tiles: bool) -> NativeServer {
        let setup = NativePublicSetup::new_without_columns(profile(blocks * 16), [3; 32], [5; 32]);
        let mut server = NativeServer::build(setup, all.to_vec()).unwrap();
        let mut db = all.to_vec();
        if tiles {
            db.par_chunks_mut(32 * 16)
                .for_each(|band| <u16 as DatabaseEntry>::interleave(band, 32));
        }
        server.db = NativeDatabase::U16(db);
        server.interleaved = tiles;
        server
    }

    // In both scan layouts, whichever the host would pick: blocks put together, a block replaced and a block added
    // are laid out as a whole build laid out in that layout, and answer as it does.
    #[test]
    fn blocks_go_into_a_table_in_either_layout() {
        let (d, rows) = (16, 32);
        let one = NativePublicSetup::new_without_columns(profile(d), [3; 32], [5; 32]);
        let request = |blocks: usize| {
            let setup =
                NativePublicSetup::new_without_columns(profile(blocks * d), [3; 32], [5; 32]);
            let mut rng =
                <rand_chacha::ChaCha20Rng as rand_chacha::rand_core::SeedableRng>::from_seed(
                    [7; 32],
                );
            NativeRequest::generate_with_rng(&setup, 9, &mut rng).unwrap()
        };
        for tiles in [false, true] {
            FORCED_LAYOUT.set(Some(tiles));
            let mut all = cells(3 * d, 21);
            let compiled: Vec<_> = all
                .chunks_exact(d * rows)
                .map(|c| NativeServer::compile_block(&one, c.to_vec()).unwrap())
                .collect();
            let wide = NativePublicSetup::new_without_columns(profile(3 * d), [3; 32], [5; 32]);
            let mut table = NativeServer::from_blocks(wide, compiled).unwrap();
            assert_eq!(table.interleaved, tiles);
            assert_eq!(table.stored_cells() == Some(&all[..]), !tiles);
            let whole = whole_in_layout(3, &all, tiles);
            assert_same(&table, &whole);
            let asked = request(3);
            assert_eq!(
                table.respond(asked.bytes()).unwrap().0,
                whole.respond(asked.bytes()).unwrap().0
            );

            let other = cells(d, 23);
            all[2 * d * rows..].copy_from_slice(&other);
            table
                .replace_block(2, NativeServer::compile_block(&one, other).unwrap())
                .unwrap();
            let whole = whole_in_layout(3, &all, tiles);
            assert_same(&table, &whole);
            assert_eq!(
                table.respond(asked.bytes()).unwrap().0,
                whole.respond(asked.bytes()).unwrap().0
            );

            let extra = cells(d, 25);
            let wider = NativePublicSetup::new_without_columns(profile(4 * d), [3; 32], [5; 32]);
            table
                .push_block(
                    wider,
                    NativeServer::compile_block(&one, extra.clone()).unwrap(),
                )
                .unwrap();
            all.extend_from_slice(&extra);
            let whole = whole_in_layout(4, &all, tiles);
            assert_same(&table, &whole);
            let asked = request(4);
            assert_eq!(
                table.respond(asked.bytes()).unwrap().0,
                whole.respond(asked.bytes()).unwrap().0
            );
        }
        FORCED_LAYOUT.set(None);
    }
}

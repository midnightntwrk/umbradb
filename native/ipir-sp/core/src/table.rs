//! A table allocated for a capacity of column blocks, compiled and answered block by block.

use crate::backend::{AnswerBackend, CpuBackend, TableChange, CPU};
use crate::request::{self, CheckedRequest};
use crate::{Error, ANSWER_MAGIC, MASKS_MAGIC};
use ipir_native_client::wire::{down, encode, packed_len};
use ipir_sp::native::NativePublicSetup;
use ipir_sp_client::{native_profile, profile::RING, TableSetup};
use rayon::prelude::*;
use reinspiring::{
    lift_ntt::{LiftContext, PreparedPublicDot},
    native::NativePreprocessed,
};
use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

static NEXT_TABLE: AtomicU64 = AtomicU64::new(1);

/// A table of `rows` rows allocated for `capacity` column blocks of [`RING`] columns, of which the first `served`
/// are compiled, answered and published.
///
/// One lock orders everything that reads or changes the table. An answer takes it only to see which compiled blocks
/// it answers with ([`Table::view`]), so it answers with one state of the table even while a block is compiled again;
/// a write takes it to change cells; a block's compile takes it to read the cells it compiles, then, once compiled,
/// to put the block in place. So setting a block is atomic for answers: an answer sees a block's old cells with its
/// old compiled state, or its new cells with its new compiled state, never one with the other. Written cells reach
/// answers only when their block is compiled again.
pub struct Table {
    number: u64,
    setup: NativePublicSetup,
    growable: bool,
    capacity: usize,
    context: HintContext,
    backend: Arc<dyn AnswerBackend>,
    state: RwLock<State>,
}

/// The query polynomials prepared for the hints, as upstream's build prepares them once per table.
struct HintContext {
    lift: LiftContext,
    polys: PreparedPublicDot,
}

struct State {
    slots: Vec<Slot>,
    served: usize,
    /// Blocks compiled aside by [`Table::prepare_block`], by number, until [`Table::serve`] or [`Table::discard`].
    prepared: BTreeMap<u64, Prepared>,
    next_prepared: u64,
}

/// A block compiled aside: the block's index, the count of writes to it its cells started from, and the block.
struct Prepared {
    base: u64,
    block: Arc<ServedBlock>,
}

/// One column block: its cells as written, and the compiled block answers use.
struct Slot {
    /// Column-major, `rows × RING`. Shared with the compiled block until a write copies it.
    cells: Arc<Vec<u16>>,
    /// Counts the changes of this block's cells (writes, prepared blocks served).
    version: u64,
    /// The count of changes the served block's cells were taken at: a compile of older cells never replaces it.
    served_version: u64,
    served: Option<Arc<ServedBlock>>,
}

/// A compiled column block, as answers use it: its cells and its compiled state. Read only, shared by the answers in
/// flight; a block compiled again replaces it in the table, and it is freed when the last answer using it ends.
pub struct ServedBlock {
    index: usize,
    rows: usize,
    cells: Arc<Vec<u16>>,
    pre: NativePreprocessed,
    masks: Vec<u8>,
    timing: BlockTiming,
}

/// How long a block's compile took: its hints, its packing (mask trace and matrix compilation), and the whole.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BlockTiming {
    pub hints: Duration,
    pub packing: Duration,
    pub total: Duration,
}

/// A block's compiled matrix as signed words: `rows × cols`, row-major, each entry centred modulo q, with the signed
/// width of its widest entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatrixWords {
    pub rows: usize,
    pub cols: usize,
    pub width: u32,
    pub words: Vec<i32>,
}

impl ServedBlock {
    /// The block's index in its table.
    pub fn index(&self) -> usize {
        self.index
    }

    pub fn rows(&self) -> usize {
        self.rows
    }

    /// Columns of the block ([`RING`]).
    pub fn width(&self) -> usize {
        self.cells.len() / self.rows
    }

    /// The block's cells as compiled, column-major: cell (row, col) of the block is `cells()[col * rows + row]`.
    pub fn cells(&self) -> &[u16] {
        &self.cells
    }

    /// The block's published masks, with no header: its first mask, then its second ([`crate::BLOCK_MASKS_BYTES`]).
    pub fn masks(&self) -> &[u8] {
        &self.masks
    }

    pub fn timing(&self) -> BlockTiming {
        self.timing
    }

    /// Upstream's compiled state of the block.
    pub fn preprocessed(&self) -> &NativePreprocessed {
        &self.pre
    }

    /// The block's compiled matrix as signed 32-bit words (`NativePreprocessed::matrix()`, then `to_compiled()`,
    /// centred), whatever width the host stores it in. Fails if an entry does not fit 32 bits.
    pub fn matrix_words(&self) -> Result<MatrixWords, Error> {
        let width = self.pre.matrix_magnitude_bits();
        let matrix = self.pre.matrix().to_compiled();
        let q = matrix.q as i128;
        let words = matrix
            .data
            .iter()
            .map(|&x| {
                let x = x as i128;
                let centred = if x >= q / 2 { x - q } else { x };
                i32::try_from(centred).map_err(|_| {
                    Error::failed(format!(
                        "a compiled matrix entry of block {} does not fit 32 bits",
                        self.index
                    ))
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(MatrixWords {
            rows: matrix.rows,
            cols: matrix.cols,
            width,
            words,
        })
    }
}

/// The served blocks of a table at one moment ([`Table::snapshot`]): the state an answer that starts now answers
/// with, however long it waits to run.
#[derive(Clone)]
pub struct Snapshot {
    table: u64,
    blocks: Vec<Arc<ServedBlock>>,
}

impl Snapshot {
    /// The served blocks, in order.
    pub fn blocks(&self) -> &[Arc<ServedBlock>] {
        &self.blocks
    }
}

/// A run of cells along one row, from column `col` of the table (cell i at column `col + i`).
#[derive(Clone, Copy, Debug)]
pub struct Run<'a> {
    pub row: usize,
    pub col: usize,
    pub cells: &'a [u16],
}

/// A block compiled aside by [`Table::prepare_block`], not served yet.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedBlock {
    /// The number [`Table::serve`] and [`Table::discard`] take, unique in the table.
    pub id: u64,
    pub index: usize,
    /// The block's published masks once it is served ([`crate::BLOCK_MASKS_BYTES`]).
    pub masks: Vec<u8>,
    pub timing: BlockTiming,
}

/// What [`Table::serve`] did.
pub struct ServedSet {
    /// The count of served blocks after it.
    pub served: usize,
    /// The indexes served, in increasing order.
    pub indexes: Vec<usize>,
    /// The compiled blocks they replaced (none for a block served for the first time), handed back to the caller.
    pub previous: Vec<Arc<ServedBlock>>,
}

/// One state of a table, as an answer sees it: the compiled blocks served when it was taken.
pub struct TableView<'a> {
    table: &'a Table,
    blocks: Vec<Arc<ServedBlock>>,
}

impl TableView<'_> {
    /// The table's number, unique in the process ([`TableChange`] names tables by it).
    pub fn number(&self) -> u64 {
        self.table.number
    }

    pub fn rows(&self) -> usize {
        self.table.rows()
    }

    /// Columns answered: the served blocks' columns.
    pub fn cols(&self) -> usize {
        self.blocks.len() * RING
    }

    /// The served blocks, in order.
    pub fn blocks(&self) -> &[Arc<ServedBlock>] {
        &self.blocks
    }

    /// The table's public setup (at the capacity's width; its identifier does not depend on the width).
    pub fn setup(&self) -> &NativePublicSetup {
        &self.table.setup
    }
}

/// What [`Table::compile_block`] did.
pub struct CompiledBlock {
    pub index: usize,
    /// The block's published masks now served ([`crate::BLOCK_MASKS_BYTES`]).
    pub masks: Vec<u8>,
    /// The count of served blocks after the compile.
    pub served: usize,
    pub timing: BlockTiming,
    /// The compiled block this one replaced, handed back to the caller, who keeps it or drops it.
    pub previous: Option<Arc<ServedBlock>>,
}

/// A call's answers, laid end to end in the order of its requests.
pub struct Answers {
    pub bytes: Vec<u8>,
    pub count: usize,
    /// The backend that answered.
    pub backend: String,
    /// What the caller should know, such as a backend that failed and the CPU that answered instead.
    pub warnings: Vec<String>,
}

/// What a table is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableInfo {
    pub number: u64,
    pub rows: usize,
    pub capacity: usize,
    pub served: usize,
    pub setup_id: [u8; 32],
    pub backend: String,
    /// Whether the table can gain blocks (its setup does not hash the column count).
    pub growable: bool,
    /// Bytes of the cells allocated for the whole capacity (pages the operating system commits as they are written).
    pub cells_bytes: usize,
    /// Bytes of the served blocks' compiled state.
    pub packing_bytes: usize,
    /// Blocks whose cells were written since they were last compiled (or, past the served ones, ever written).
    pub pending: Vec<usize>,
    /// Blocks compiled aside and not served yet: (number, index), by number.
    pub prepared: Vec<(u64, usize)>,
}

impl Table {
    /// Allocates a table of `rows` rows for `capacity` column blocks, and compiles and serves `blocks`: the cells of
    /// its first blocks, each `rows × RING` column-major (cell (row, col) of a block at `col * rows + row`), at least
    /// one and at most `capacity`. The other blocks' cells are zeros. Returns the table and each served block's masks.
    ///
    /// Runs on the current rayon pool: called inside `ThreadPool::install`, all of its work stays in that pool.
    pub fn build(
        rows: usize,
        capacity: usize,
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        if capacity == 0 {
            return Err(Error::invalid(
                "a table is allocated for at least one column block",
            ));
        }
        let cols = capacity
            .checked_mul(RING)
            .ok_or_else(|| Error::invalid("a table's capacity is too large"))?;
        let setup = TableSetup::new(rows, cols)
            .map_err(|e| {
                Error::invalid(format!(
                    "a table of {rows} rows cannot be allocated for {capacity} column blocks: {e}"
                ))
            })?
            .into_native();
        Self::assemble(setup, true, blocks, backend)
    }

    /// [`Table::build_on_setup`] on upstream's `NativePublicSetup::new` of the profile at `rows × cols`, with `seed`
    /// and `snapshot`, as earlier servers of this scheme made their setups. For comparisons only.
    #[doc(hidden)]
    pub fn build_on_upstream_setup(
        rows: usize,
        cols: usize,
        seed: [u8; 32],
        snapshot: [u8; 32],
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        let profile = native_profile(rows, cols).map_err(Error::invalid)?;
        Self::build_on_setup(
            NativePublicSetup::new(profile, seed, snapshot),
            blocks,
            backend,
        )
    }

    /// A table on an upstream setup chosen by the caller (`NativePublicSetup::new` with a seed and a snapshot, as
    /// earlier servers of this scheme made them), whose identifier hashes the column count: its capacity is the setup's
    /// width, all served, and it cannot grow. For comparing this table's bytes with another server's on the same setup only.
    #[doc(hidden)]
    pub fn build_on_setup(
        setup: NativePublicSetup,
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        let capacity = setup.profile().cols() / setup.profile().packing().d();
        if blocks.len() != capacity {
            return Err(Error::invalid(format!(
                "a table on a fixed setup serves all of its {capacity} blocks, got {}",
                blocks.len()
            )));
        }
        Self::assemble(setup, false, blocks, backend)
    }

    fn assemble(
        setup: NativePublicSetup,
        growable: bool,
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        let p = setup.profile();
        let (rows, d) = (p.rows(), p.packing().d());
        let capacity = p.cols() / d;
        if !p.is_two_mask() || p.published_mask_bits() == 64 || d != RING {
            return Err(Error::invalid(
                "a table needs the two-mask profile with rounded masks of ipir-sp-1",
            ));
        }
        if rows * p.cols() > 1 << 30 {
            return Err(Error::invalid(
                "a table holds at most 2^30 cells of 16 bits",
            ));
        }
        if blocks.is_empty() || blocks.len() > capacity {
            return Err(Error::invalid(format!(
                "a table allocated for {capacity} column blocks is built with 1 to {capacity} blocks of cells, got {}",
                blocks.len()
            )));
        }
        let block_len = rows * d;
        if let Some((index, block)) = blocks
            .iter()
            .enumerate()
            .find(|(_, block)| block.len() != block_len)
        {
            return Err(Error::invalid(format!(
                "a column block of a {rows}-row table is {block_len} cells, block {index} has {}",
                block.len()
            )));
        }
        check_plaintexts(&setup, blocks.iter().flatten().copied())?;
        let context = HintContext::new(&setup)?;
        let served = blocks.len();
        let mut slots: Vec<Slot> = blocks
            .into_iter()
            .map(|cells| Slot {
                cells: Arc::new(cells),
                version: 0,
                served_version: 0,
                served: None,
            })
            .collect();
        slots.extend((served..capacity).map(|_| Slot {
            cells: Arc::new(vec![0u16; block_len]),
            version: 0,
            served_version: 0,
            served: None,
        }));
        let compiled = slots
            .iter()
            .take(served)
            .enumerate()
            .map(|(index, slot)| {
                compile_cells(&setup, &context, index, slot.cells.clone()).map(Arc::new)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let masks = compiled.iter().map(|block| block.masks.clone()).collect();
        let number = NEXT_TABLE.fetch_add(1, Ordering::Relaxed);
        let table = Self {
            number,
            setup,
            growable,
            capacity,
            context,
            backend,
            state: RwLock::new(State {
                slots: Vec::new(),
                served: 0,
                prepared: BTreeMap::new(),
                next_prepared: 1,
            }),
        };
        {
            let mut state = table.write_state();
            state.slots = slots;
            table
                .backend
                .changed(number, TableChange::Built { rows, capacity });
            for block in compiled {
                table
                    .backend
                    .changed(number, TableChange::BlockCompiled { block: &block });
                let index = block.index;
                state.slots[index].served = Some(block);
            }
            state.served = served;
            table
                .backend
                .changed(number, TableChange::Served { blocks: served });
        }
        Ok((table, masks))
    }

    /// The table's number, unique in the process.
    pub fn number(&self) -> u64 {
        self.number
    }

    pub fn rows(&self) -> usize {
        self.setup.profile().rows()
    }

    /// Column blocks allocated.
    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Column blocks served: the first ones.
    pub fn served(&self) -> usize {
        self.read_state().served
    }

    /// The setup identifier every request, answer and masks file of the table carries.
    pub fn setup_id(&self) -> [u8; 32] {
        self.setup.id()
    }

    pub fn backend(&self) -> &str {
        self.backend.name()
    }

    /// The served blocks now: one state of the table, which a compile or a serve that follows does not change. An
    /// answer started with it ([`Table::respond_at`]) answers with these blocks, however late it runs.
    pub fn snapshot(&self) -> Snapshot {
        let state = self.read_state();
        let blocks = state.slots[..state.served]
            .iter()
            .map(|slot| {
                slot.served
                    .clone()
                    .expect("every block below the served count is compiled")
            })
            .collect();
        Snapshot {
            table: self.number,
            blocks,
        }
    }

    /// The served blocks now, as a backend sees them ([`Table::snapshot`]).
    pub fn view(&self) -> TableView<'_> {
        let snapshot = self.snapshot();
        TableView {
            table: self,
            blocks: snapshot.blocks,
        }
    }

    /// Writes `cells` along row `row` from column `col` (cell i at column `col + i`), in place, into whichever blocks
    /// they reach. Answers do not see them until each block is compiled again ([`Table::compile_block`]). Returns the
    /// blocks written. A block whose compiled state answers still use is copied before its first write after a compile.
    pub fn write(&self, row: usize, col: usize, cells: &[u16]) -> Result<Vec<usize>, Error> {
        let (rows, cols) = (self.rows(), self.capacity * RING);
        if cells.is_empty() {
            return Err(Error::invalid("a write holds at least one cell"));
        }
        if row >= rows {
            return Err(Error::invalid(format!(
                "row {row} is outside a table of {rows} rows"
            )));
        }
        if col >= cols || cells.len() > cols - col {
            return Err(Error::invalid(format!(
                "{} cells from column {col} do not fit a table allocated for {cols} columns",
                cells.len()
            )));
        }
        check_plaintexts(&self.setup, cells.iter().copied())?;
        let (first, last) = (col / RING, (col + cells.len() - 1) / RING);
        let mut state = self.write_state();
        for block in first..=last {
            let slot = &mut state.slots[block];
            slot.version += 1;
            let target = Arc::make_mut(&mut slot.cells);
            let (start, end) = (
                col.max(block * RING),
                (col + cells.len()).min((block + 1) * RING),
            );
            for c in start..end {
                target[(c - block * RING) * rows + row] = cells[c - col];
            }
        }
        Ok((first..=last).collect())
    }

    /// Compiles block `index` from its cells as written: again, when it is served, or for the first time when it is
    /// the first block past the served ones (records reached it), which serves it. The block is compiled outside the
    /// lock, so answers go on meanwhile with the block's old state, and put in place under it. The compiled block it
    /// replaces is handed back. When two compiles of one block overlap, or a prepared block of it is served while it
    /// runs, the later cells stay.
    pub fn compile_block(&self, index: usize) -> Result<CompiledBlock, Error> {
        let (cells, version) = {
            let state = self.read_state();
            if index >= self.capacity {
                return Err(Error::invalid(format!(
                    "block {index} is outside a table allocated for {} column blocks",
                    self.capacity
                )));
            }
            if index > state.served {
                return Err(Error::invalid(format!(
                    "block {index} cannot be compiled before block {}: a table serves its first blocks",
                    state.served
                )));
            }
            if index == state.served && !self.growable {
                return Err(Error::invalid(
                    "a table on a setup that hashes its column count cannot gain a block",
                ));
            }
            let slot = &state.slots[index];
            (slot.cells.clone(), slot.version)
        };
        let block = Arc::new(compile_cells(&self.setup, &self.context, index, cells)?);
        let mut state = self.write_state();
        let served = state.served;
        let slot = &mut state.slots[index];
        if let Some(current) = slot
            .served
            .as_ref()
            .filter(|_| slot.served_version > version)
        {
            // Later cells were served while this compile ran (another compile, or a prepared block): they stay,
            // and this one is dropped.
            return Ok(CompiledBlock {
                index,
                masks: current.masks.clone(),
                served,
                timing: block.timing,
                previous: None,
            });
        }
        let previous = slot.served.replace(block.clone());
        slot.served_version = version;
        self.backend
            .changed(self.number, TableChange::BlockCompiled { block: &block });
        if index == served {
            state.served += 1;
            self.backend.changed(
                self.number,
                TableChange::Served {
                    blocks: state.served,
                },
            );
        }
        Ok(CompiledBlock {
            index,
            masks: block.masks.clone(),
            served: state.served,
            timing: block.timing,
            previous,
        })
    }

    /// Compiles block `index` aside, without serving it: from `cells` (the block's `rows × RING` cells,
    /// column-major) when given, else from its cells as written, with `runs` written over them (each inside the
    /// block). The copy and the compile run on the calling thread and the current rayon pool; the table's lock is taken
    /// only to read the block's cells and to keep the result. Answers do not see the block until [`Table::serve`]; the
    /// table's own cells do not change until then either.
    pub fn prepare_block(
        &self,
        index: usize,
        cells: Option<&[u16]>,
        runs: &[Run<'_>],
    ) -> Result<PreparedBlock, Error> {
        let rows = self.rows();
        if index >= self.capacity {
            return Err(Error::invalid(format!(
                "block {index} is outside a table allocated for {} column blocks",
                self.capacity
            )));
        }
        if let Some(cells) = cells {
            if cells.len() != rows * RING {
                return Err(Error::invalid(format!(
                    "a column block of a {rows}-row table is {} cells, got {}",
                    rows * RING,
                    cells.len()
                )));
            }
            check_plaintexts(&self.setup, cells.iter().copied())?;
        }
        let (start, end) = (index * RING, (index + 1) * RING);
        for run in runs {
            if run.cells.is_empty()
                || run.row >= rows
                || run.col < start
                || run.col + run.cells.len() > end
            {
                return Err(Error::invalid(format!(
                    "a run of {} cells at row {} from column {} is not inside block {index} (columns {start} to {})",
                    run.cells.len(),
                    run.row,
                    run.col,
                    end - 1
                )));
            }
            check_plaintexts(&self.setup, run.cells.iter().copied())?;
        }
        let (base, version) = {
            let state = self.read_state();
            let slot = &state.slots[index];
            (slot.cells.clone(), slot.version)
        };
        let mut new = match cells {
            Some(cells) => cells.to_vec(),
            None => base.as_ref().clone(),
        };
        drop(base);
        for run in runs {
            for (i, &value) in run.cells.iter().enumerate() {
                new[(run.col - start + i) * rows + run.row] = value;
            }
        }
        let block = Arc::new(compile_cells(
            &self.setup,
            &self.context,
            index,
            Arc::new(new),
        )?);
        let mut state = self.write_state();
        let id = state.next_prepared;
        state.next_prepared += 1;
        let prepared = PreparedBlock {
            id,
            index,
            masks: block.masks.clone(),
            timing: block.timing,
        };
        state.prepared.insert(
            id,
            Prepared {
                base: version,
                block,
            },
        );
        Ok(prepared)
    }

    /// Serves the prepared blocks `ids` together, in one step under the table's lock: an answer sees all of them or
    /// none. Each block's cells become the table's, and the compiled block it replaces is handed back. All are
    /// checked before any is served, so a refusal serves none and keeps them all prepared: an unknown number, two of
    /// one block, a block whose cells changed since it was prepared (a write, or another prepared block served), a
    /// block past the served ones that does not continue them.
    pub fn serve(&self, ids: &[u64]) -> Result<ServedSet, Error> {
        let mut state = self.write_state();
        if ids.is_empty() {
            return Err(Error::invalid("serve takes at least one prepared block"));
        }
        let mut chosen: Vec<(usize, u64)> = Vec::with_capacity(ids.len());
        for &id in ids {
            let prepared = state.prepared.get(&id).ok_or_else(|| {
                Error::invalid(format!(
                    "no prepared block {id}: it was served, discarded, or never made"
                ))
            })?;
            let index = prepared.block.index;
            if chosen.iter().any(|&(other, _)| other == index) {
                return Err(Error::invalid(format!(
                    "two prepared blocks of block {index} in one serve"
                )));
            }
            if state.slots[index].version != prepared.base {
                return Err(Error::invalid(format!(
                    "block {index}'s cells changed since prepared block {id} was made from them: prepare it again"
                )));
            }
            chosen.push((index, id));
        }
        chosen.sort_unstable();
        let mut served = state.served;
        for &(index, _) in &chosen {
            if index == served {
                served += 1;
            } else if index > served {
                return Err(Error::invalid(format!(
                    "block {index} cannot be served before block {served}: a table serves its first blocks"
                )));
            }
        }
        if served > state.served && !self.growable {
            return Err(Error::invalid(
                "a table on a setup that hashes its column count cannot gain a block",
            ));
        }
        let mut previous = Vec::new();
        for &(index, id) in &chosen {
            let prepared = state.prepared.remove(&id).expect("checked above");
            let slot = &mut state.slots[index];
            slot.cells = prepared.block.cells.clone();
            slot.version += 1;
            slot.served_version = slot.version;
            self.backend.changed(
                self.number,
                TableChange::BlockCompiled {
                    block: &prepared.block,
                },
            );
            previous.extend(slot.served.replace(prepared.block));
        }
        if served > state.served {
            state.served = served;
            self.backend
                .changed(self.number, TableChange::Served { blocks: served });
        }
        Ok(ServedSet {
            served,
            indexes: chosen.iter().map(|&(index, _)| index).collect(),
            previous,
        })
    }

    /// Drops a prepared block. False if there was none of that number.
    pub fn discard(&self, id: u64) -> bool {
        self.write_state().prepared.remove(&id).is_some()
    }

    /// A served block's published masks ([`crate::BLOCK_MASKS_BYTES`], no header).
    pub fn block_masks(&self, index: usize) -> Result<Vec<u8>, Error> {
        let state = self.read_state();
        match state.slots.get(index).and_then(|slot| slot.served.as_ref()) {
            Some(block) if index < state.served => Ok(block.masks.clone()),
            _ => Err(Error::invalid(format!(
                "block {index} is not served: the table serves blocks 0 to {}",
                state.served - 1
            ))),
        }
    }

    /// The table's published masks file for its served blocks, as upstream's `NativePublished::to_bytes` writes it:
    /// the magic, the setup identifier, every served block's first mask, then every one's second mask.
    pub fn published_masks(&self) -> Vec<u8> {
        let view = self.view();
        let half = view.blocks[0].masks.len() / 2;
        let mut out = Vec::with_capacity(36 + view.blocks.len() * 2 * half);
        out.extend(MASKS_MAGIC);
        out.extend(self.setup.id());
        for block in &view.blocks {
            out.extend(&block.masks[..half]);
        }
        for block in &view.blocks {
            out.extend(&block.masks[half..]);
        }
        out
    }

    /// Answers a call: requests laid end to end, each one of this table's length. Every request is checked first, so
    /// a request the scheme refuses refuses the whole call and nothing is answered ([`crate::ErrorKind::Refused`]).
    /// The answers are laid end to end in the requests' order, each the bytes upstream's `NativeServer::respond`
    /// gives for the served blocks. When a backend other than the CPU fails, the CPU answers the call and a warning
    /// says so.
    pub fn respond(&self, call: &[u8]) -> Result<Answers, Error> {
        self.respond_at(&self.snapshot(), call)
    }

    /// As [`Table::respond`], with the served blocks of `snapshot`, taken when the call arrived: blocks compiled or
    /// served since do not reach it.
    pub fn respond_at(&self, snapshot: &Snapshot, call: &[u8]) -> Result<Answers, Error> {
        if snapshot.table != self.number {
            return Err(Error::invalid("this snapshot is another table's"));
        }
        let requests = request::check_call(&self.setup, call)?;
        let view = TableView {
            table: self,
            blocks: snapshot.blocks.clone(),
        };
        let mut warnings = Vec::new();
        let mut by = self.backend.name().to_string();
        let attempt = catch_unwind(AssertUnwindSafe(|| self.backend.answer(&view, &requests)));
        let bodies = match attempt {
            Ok(Ok(bodies)) => bodies,
            failure => {
                let why = match failure {
                    Ok(Err(failure)) => failure.0,
                    _ => "it panicked".to_string(),
                };
                if by == CPU {
                    return Err(Error::failed(format!("the CPU's answer failed: {why}")));
                }
                warnings.push(format!(
                    "the {by} backend failed to answer a call of {} requests ({why}); the CPU answered it",
                    requests.len()
                ));
                by = CPU.to_string();
                CpuBackend.answer(&view, &requests).map_err(|failure| {
                    Error::failed(format!("the CPU's answer failed: {failure}"))
                })?
            }
        };
        let cols = view.cols();
        if bodies.len() != requests.len() || bodies.iter().any(|body| body.len() != cols) {
            return Err(Error::failed(format!(
                "the {by} backend gave answers of the wrong shape"
            )));
        }
        let p = self.setup.profile();
        let (q, bits) = (p.packing().q(), p.response_bits());
        let each = 36 + 32 + packed_len(cols, bits);
        let mut bytes = Vec::with_capacity(requests.len() * each);
        for (request, body) in requests.iter().zip(&bodies) {
            bytes.extend(ANSWER_MAGIC);
            bytes.extend(self.setup.id());
            bytes.extend(request.digest());
            bytes.extend(encode(&down(body, q, bits), bits));
        }
        Ok(Answers {
            bytes,
            count: requests.len(),
            backend: by,
            warnings,
        })
    }

    /// Checks a call as [`Table::respond`] does, without answering it.
    pub fn check_call(&self, call: &[u8]) -> Result<Vec<CheckedRequest>, Error> {
        request::check_call(&self.setup, call)
    }

    pub fn info(&self) -> TableInfo {
        let state = self.read_state();
        let pending = state
            .slots
            .iter()
            .enumerate()
            .filter(|(index, slot)| match &slot.served {
                Some(block) if *index < state.served => !Arc::ptr_eq(&slot.cells, &block.cells),
                _ => slot.version > 0,
            })
            .map(|(index, _)| index)
            .collect();
        TableInfo {
            number: self.number,
            rows: self.rows(),
            capacity: self.capacity,
            served: state.served,
            setup_id: self.setup.id(),
            backend: self.backend.name().to_string(),
            growable: self.growable,
            cells_bytes: self.capacity * RING * self.rows() * 2,
            packing_bytes: state.slots[..state.served]
                .iter()
                .filter_map(|slot| slot.served.as_ref())
                .map(|block| block.pre.coefficient_bytes())
                .sum(),
            pending,
            prepared: state
                .prepared
                .iter()
                .map(|(&id, prepared)| (id, prepared.block.index))
                .collect(),
        }
    }

    fn read_state(&self) -> RwLockReadGuard<'_, State> {
        self.state
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write_state(&self) -> RwLockWriteGuard<'_, State> {
        self.state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Drop for Table {
    fn drop(&mut self) {
        self.backend.changed(self.number, TableChange::Released);
    }
}

impl HintContext {
    fn new(setup: &NativePublicSetup) -> Result<Self, Error> {
        let p = setup.profile();
        let (d, q) = (p.packing().d(), p.packing().q());
        let lift = LiftContext::new(d, q).map_err(failed)?;
        let polys = lift
            .prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))
            .map_err(failed)?;
        Ok(Self { lift, polys })
    }
}

/// Every cell must be a canonical plaintext of the profile (below p); with 16-bit cells every `u16` is.
fn check_plaintexts(
    setup: &NativePublicSetup,
    mut cells: impl Iterator<Item = u16>,
) -> Result<(), Error> {
    let p = setup.profile().packing().p();
    if p <= u64::from(u16::MAX) && cells.any(|cell| u64::from(cell) >= p) {
        return Err(Error::invalid(format!("a cell is {p} or more")));
    }
    Ok(())
}

/// Compiles one block alone by the calls upstream's build makes for it: its hints (each column's polynomials dotted
/// with the prepared query polynomials), then its packing state (`NativePreprocessed::build_two_mask`), then its
/// published masks.
fn compile_cells(
    setup: &NativePublicSetup,
    context: &HintContext,
    index: usize,
    cells: Arc<Vec<u16>>,
) -> Result<ServedBlock, Error> {
    let start = Instant::now();
    let p = setup.profile();
    let (rows, d) = (p.rows(), p.packing().d());
    let hints = (0..d)
        .into_par_iter()
        .map(|col| {
            let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
                .chunks_exact(d)
                .map(|poly| poly.iter().map(|&x| u64::from(x)).collect())
                .collect();
            context.lift.public_dot(&context.polys, &coeffs)
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(failed)?;
    let hints_time = start.elapsed();
    let pack_start = Instant::now();
    let pre = NativePreprocessed::build_two_mask(setup.packing_setup(), &hints).map_err(failed)?;
    let packing = pack_start.elapsed();
    let q = p.packing().q();
    let bits = p.published_mask_bits();
    let other = pre
        .other_mask()
        .ok_or_else(|| Error::failed("a two-mask compile gave no second mask"))?;
    let mut masks = encode(&down(pre.mask(), q, bits), bits);
    masks.extend(encode(&down(other, q, bits), bits));
    Ok(ServedBlock {
        index,
        rows,
        cells,
        pre,
        masks,
        timing: BlockTiming {
            hints: hints_time,
            packing,
            total: start.elapsed(),
        },
    })
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::failed(format!("IPIR+SP: {error}"))
}

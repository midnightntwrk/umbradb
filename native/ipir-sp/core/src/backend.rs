//! The seam between a table and what answers its requests: "answer these requests against this state of this
//! table". The CPU's implementation is [`CpuBackend`], upstream's answer assembled from its public functions; a device
//! backend answers all of a call's requests in one scan behind the same trait, without touching the callers.

use crate::{CheckedRequest, ServedBlock, TableView};
use rayon::prelude::*;
use reinspiring::{native_kernel::PreparedU16Query, ReinspiringError};
use std::fmt;
use std::sync::Arc;

/// The name of the CPU backend.
pub const CPU: &str = "cpu";

/// Why a backend could not answer a call. It is not a refusal: every request was checked before the backend saw it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnswerFailure(pub String);

impl fmt::Display for AnswerFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<ReinspiringError> for AnswerFailure {
    fn from(error: ReinspiringError) -> Self {
        Self(format!("IPIR+SP: {error}"))
    }
}

/// A change of a table, as it passes through [`AnswerBackend::changes`] (and, by default, [`AnswerBackend::changed`]).
/// Changes of one table arrive in the order they happen, under the table's lock, before any answer can see them; a
/// backend keeps what it needs (a device's copy of a block) and returns quickly.
#[derive(Clone, Copy)]
pub enum TableChange<'a> {
    /// The table was allocated: its rows and its capacity in column blocks. Its blocks follow, one by one.
    Built { rows: usize, capacity: usize },
    /// A column block was compiled, for the first time or again; it replaces the block of that index.
    BlockCompiled { block: &'a ServedBlock },
    /// The count of served blocks (the first ones) is now `blocks`: answers cover `blocks × RING` columns.
    Served { blocks: usize },
    /// The table is gone; nothing of it will be asked again.
    Released,
}

/// What answers a table's requests.
pub trait AnswerBackend: Send + Sync {
    /// The backend's name (`cpu` for [`CpuBackend`]).
    fn name(&self) -> &str;

    /// Answers every request of a call against `table`'s served blocks: for each request, in order, the answer's
    /// `cols` coefficients modulo q (before the rounding and encoding that every backend shares).
    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure>;

    /// A change of the table `table` (a number unique in the process). The CPU keeps nothing apart from the table.
    ///
    /// It is called under the table's lock, with answers and the JavaScript thread's calls on the table waiting: it
    /// must not block. A device's upload is queued and returns at once; the device catches up before it answers.
    fn changed(&self, _table: u64, _change: TableChange<'_>) {}

    /// The changes of one step of the table `table`, in the order they happen, in one call: a build (`Built`, each
    /// block, `Served`), a block put in place (`BlockCompiled`, then `Served` when it was the first past the served
    /// ones), a set of prepared blocks served together (each block, then `Served` when the count rose), a release
    /// (`Released`). The step is in place, whole, before the call, under the table's lock, so a backend sees a set of
    /// blocks served together at once; like [`AnswerBackend::changed`], it must not block.
    ///
    /// A panic in it does not undo the step: the table marks its backend failed, and the CPU answers its calls from
    /// then on, each with a warning; a build whose backend panics fails. By default it passes each change to
    /// [`AnswerBackend::changed`], in order.
    fn changes(&self, table: u64, changes: &[TableChange<'_>]) {
        for &change in changes {
            self.changed(table, change);
        }
    }
}

/// Upstream's answer on the CPU: per request, the first pass over every served column (`PreparedU16Query::dot`, as
/// `NativeServer::respond` scans on hosts that keep the column-major layout), then every block's packing
/// (`prepare_keys`, `prepare_pack`, `finish_two_mask`), on the current rayon pool.
#[derive(Clone, Copy, Debug, Default)]
pub struct CpuBackend;

impl AnswerBackend for CpuBackend {
    fn name(&self) -> &str {
        CPU
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        requests
            .iter()
            .map(|request| answer_one(table, request))
            .collect()
    }
}

fn answer_one(table: &TableView<'_>, request: &CheckedRequest) -> Result<Vec<u64>, AnswerFailure> {
    let rows = table.rows();
    let blocks = table.blocks();
    let first = blocks
        .first()
        .ok_or_else(|| AnswerFailure("the table serves no column block".into()))?;
    let d = first.width();
    let q = table.setup().profile().packing().q();
    let query = PreparedU16Query::new(request.query(), q)?;
    let mut first_pass = vec![0u64; blocks.len() * d];
    first_pass
        .par_chunks_mut(d)
        .zip(blocks.par_iter())
        .for_each(|(out, block)| {
            out.par_iter_mut()
                .zip(block.cells().par_chunks_exact(rows))
                .for_each(|(out, column)| *out = query.dot(column))
        });
    let keys = first.preprocessed().prepare_keys(request.keys())?;
    let bodies = blocks
        .par_iter()
        .zip(first_pass.par_chunks_exact(d))
        .map(|(block, pass)| -> Result<Vec<u64>, AnswerFailure> {
            let pending = block.preprocessed().prepare_pack(&keys)?;
            Ok(pending.finish_two_mask(pass)?.rows().2.to_vec())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(bodies.into_iter().flatten().collect())
}

/// The backends this build has, by name, in the order a server would try them.
pub fn backends() -> Vec<&'static str> {
    vec![CPU]
}

/// The backend of that name, if this build has it.
pub fn backend(name: &str) -> Option<Arc<dyn AnswerBackend>> {
    match name {
        CPU => Some(Arc::new(CpuBackend)),
        _ => None,
    }
}

//! A table's part on a device as every device backend keeps it: the device's own part (its memory), the blocks the
//! table's steps set, the blocks the device holds by index, the calls made against those and the copy that waits for
//! them, and a failure that ends the table's use of the device.

use super::compile::Residents;
use super::ops::Footprint;
use crate::ServedBlock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The blocks the table holds now, as its changes told them, and a failure that ended the table's use of the device.
struct Logical {
    blocks: Vec<Option<Arc<ServedBlock>>>,
    failed: Option<String>,
}

/// The calls made against the blocks the device holds, not answered yet, and the copy that waits for them.
struct Asked {
    /// Calls made against the blocks the device holds and not answered yet: a copy waits until there are none.
    present: usize,
    /// A copy is under way: a call made now is not counted against the blocks it replaces.
    copying: bool,
    /// The blocks the device holds, as the last copy left them: read here without waiting for the device's lock.
    held: Vec<Option<Arc<ServedBlock>>>,
}

/// A call made against the blocks the device holds, until it is answered (dropped): no copy replaces them meanwhile.
pub(crate) struct PresentCall<T>(Arc<DeviceTable<T>>);

impl<T> Drop for PresentCall<T> {
    fn drop(&mut self) {
        let mut asked = lock(&self.0.asked);
        asked.present -= 1;
        drop(asked);
        self.0.asked_changed.notify_all();
    }
}

/// A table on a device: `part` is the device's own (its memory, freed when the table is dropped).
pub(crate) struct DeviceTable<T> {
    /// The table's number in the process.
    pub number: u64,
    /// What the table takes on the device, from its allocation to its release.
    pub footprint: Footprint,
    /// The device's part of the table.
    pub part: T,
    logical: Mutex<Logical>,
    /// The blocks whose cells and matrix the device holds, by index. A call takes it to read, a block's upload to
    /// write: a call sees a block's old cells with its old matrix, or both new, never one with the other.
    physical: RwLock<Vec<Option<Arc<ServedBlock>>>>,
    asked: Mutex<Asked>,
    asked_changed: Condvar,
    /// An upload of the blocks set is running or queued on a thread of its own.
    pub upload_scheduled: AtomicBool,
    pub released: AtomicBool,
    /// The table's blocks compiled on the device and not installed yet: their copies there.
    pub residents: Residents,
}

impl<T> DeviceTable<T> {
    /// Table `number` of `capacity` blocks, whose device part `part` was allocated for that capacity: it holds no block.
    pub fn new(number: u64, footprint: Footprint, part: T, capacity: usize) -> Self {
        Self {
            number,
            footprint,
            part,
            logical: Mutex::new(Logical {
                blocks: vec![None; capacity],
                failed: None,
            }),
            physical: RwLock::new(vec![None; capacity]),
            asked: Mutex::new(Asked {
                present: 0,
                copying: false,
                held: vec![None; capacity],
            }),
            asked_changed: Condvar::new(),
            upload_scheduled: AtomicBool::new(false),
            released: AtomicBool::new(false),
            residents: Residents::default(),
        }
    }

    /// Counts a call made against `blocks` when the device holds them now and no copy is under way: the copy that
    /// would replace them waits until the call is answered ([`PresentCall`] dropped). `None` otherwise. Never waits.
    pub fn hold_present(self: &Arc<Self>, blocks: &[Arc<ServedBlock>]) -> Option<PresentCall<T>> {
        let mut asked = lock(&self.asked);
        if asked.copying || !prefix(&asked.held, blocks) {
            return None;
        }
        asked.present += 1;
        Some(PresentCall(self.clone()))
    }

    /// Waits until no call made against the blocks the device holds is still to be answered, and no other copy is
    /// under way, then marks a copy under way. False when the table was released meanwhile: nothing is to be copied.
    pub fn begin_copy(&self) -> bool {
        let mut asked = lock(&self.asked);
        while (asked.present > 0 || asked.copying) && !self.released.load(Ordering::Acquire) {
            asked = self
                .asked_changed
                .wait(asked)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        if self.released.load(Ordering::Acquire) {
            return false;
        }
        asked.copying = true;
        true
    }

    /// Ends the copy [`DeviceTable::begin_copy`] began: the device holds `held`.
    pub fn end_copy(&self, held: Vec<Option<Arc<ServedBlock>>>) {
        let mut asked = lock(&self.asked);
        asked.copying = false;
        asked.held = held;
        drop(asked);
        self.asked_changed.notify_all();
    }

    /// Marks the table released and wakes a copy waiting for its calls.
    pub fn release(&self) {
        self.released.store(true, Ordering::Release);
        let _asked = lock(&self.asked);
        self.asked_changed.notify_all();
    }

    /// Records the blocks of one step of the table (a build, a block put in place, a set served together) at once,
    /// so that an upload copies all of them or none; the device copy follows at the next upload.
    pub fn set_step(&self, blocks: &[&Arc<ServedBlock>]) {
        let mut logical = lock(&self.logical);
        for block in blocks {
            if let Some(slot) = logical.blocks.get_mut(block.index()) {
                *slot = Some((*block).clone());
            }
        }
    }

    /// Why the table can no longer be answered on the device, if it cannot.
    pub fn failed(&self) -> Option<String> {
        lock(&self.logical).failed.clone()
    }

    /// Ends the table's use of the device with `why`.
    pub fn fail(&self, why: &str) {
        let mut logical = lock(&self.logical);
        if logical.failed.is_none() {
            logical.failed = Some(why.to_string());
        }
    }

    pub fn read(&self) -> RwLockReadGuard<'_, Vec<Option<Arc<ServedBlock>>>> {
        self.physical
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn write(&self) -> RwLockWriteGuard<'_, Vec<Option<Arc<ServedBlock>>>> {
        self.physical
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether the table's latest blocks hold `blocks` (the blocks an answer was asked against) as their first ones.
    pub fn current(&self, blocks: &[Arc<ServedBlock>]) -> bool {
        prefix(&lock(&self.logical).blocks, blocks)
    }

    /// Blocks set and not yet on the device, given what the device holds.
    pub fn pending(
        &self,
        physical: &[Option<Arc<ServedBlock>>],
    ) -> Result<Vec<Arc<ServedBlock>>, String> {
        let logical = lock(&self.logical);
        if let Some(why) = &logical.failed {
            return Err(why.clone());
        }
        Ok(logical
            .blocks
            .iter()
            .zip(physical)
            .filter_map(|(want, have)| match (want, have) {
                (Some(want), Some(have)) if Arc::ptr_eq(want, have) => None,
                (Some(want), _) => Some(want.clone()),
                (None, _) => None,
            })
            .collect())
    }
}

/// Whether `held` holds `blocks` as its first blocks, the very same ones.
fn prefix(held: &[Option<Arc<ServedBlock>>], blocks: &[Arc<ServedBlock>]) -> bool {
    blocks.len() <= held.len()
        && blocks
            .iter()
            .zip(held)
            .all(|(want, have)| have.as_ref().is_some_and(|have| Arc::ptr_eq(want, have)))
}

/// Whether the device holds `blocks` as the table's first blocks.
pub(crate) fn holds(physical: &[Option<Arc<ServedBlock>>], blocks: &[Arc<ServedBlock>]) -> bool {
    prefix(physical, blocks)
}

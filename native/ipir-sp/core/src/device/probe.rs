//! The probe of a device backend, the same for every device ([`probe_device`]): the device opened and its kernels
//! compiled, a call of 32 requests answered on a small table and compared with the CPU's bytes, on a device that
//! compiles column blocks the table's block compiled there and compared with the CPU's compile, one buffer of the
//! largest size a table allocates taken and freed; a backend that passes is kept by its name ([`Probed`]).

use super::backend::{panic_text, DeviceAnswerBackend, DeviceBackend};
use super::compile::BlockBuild;
use super::ops::{words, Device};
use super::prep::BuildPrep;
use crate::backend::{AnswerBackend, CpuBackend};
use crate::probe::{DeviceLimits, Settings};
use crate::{ServedBlock, Table};
use ipir_sp_client::profile::RING;
use std::any::Any;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::Instant;

/// A device backend that passed its probe, as [`crate::Backends`] keeps it: an answer backend with the hooks every
/// device backend has ([`DeviceAnswerBackend`]), and the backend's own type for its own hooks ([`Probed::own`]).
pub struct Probed {
    answers: Arc<dyn AnswerBackend>,
    backend: Arc<dyn DeviceAnswerBackend>,
    /// An `Arc<DeviceBackend<D>>` of the backend's device `D`.
    own: Box<dyn Any + Send + Sync>,
}

impl Probed {
    fn new<D: Device>(backend: Arc<DeviceBackend<D>>) -> Self {
        Self {
            answers: backend.clone(),
            own: Box::new(backend.clone()),
            backend,
        }
    }

    /// The backend's name (`wgpu`).
    pub fn name(&self) -> &str {
        self.backend.name()
    }

    /// The backend as tables are placed on it.
    pub fn answers(&self) -> Arc<dyn AnswerBackend> {
        self.answers.clone()
    }

    /// The backend with the hooks every device backend has.
    pub fn backend(&self) -> &Arc<dyn DeviceAnswerBackend> {
        &self.backend
    }

    /// The backend as its own type, when its device is `D`.
    pub fn own<D: Device>(&self) -> Option<&Arc<DeviceBackend<D>>> {
        self.own.downcast_ref()
    }
}

/// What the probe of a device backend found.
pub struct ProbeOutcome {
    /// The device in a few words, once it was opened.
    pub adapter: Option<String>,
    pub limits: Option<DeviceLimits>,
    /// How long the probe took.
    pub ms: f64,
    pub result: Result<Probed, String>,
    /// What to check on the host, when the backend knows a likely cause of the failure.
    pub hint: Option<String>,
    /// On a device that compiles column blocks and passed: why it compiles none (its compile of the probe's block
    /// failed or differed from the CPU's), the CPU compiling them instead.
    pub compiles_refused: Option<String>,
}

/// Rows and columns of the probe's table.
const PROBE_ROWS: usize = 2048;
/// Requests of the probe's call.
const PROBE_REQUESTS: usize = 32;

/// The probe of the device backend over `D`: opens the device (or fails with the test switch `no_adapter`, as on a
/// host without a GPU), answers the probe's call on a table of 2,048 × 2,048 and compares its bytes with the CPU's,
/// then allocates and frees one buffer of the largest size a table allocates there (the smaller of the device's own
/// and the memory budget). A panic in it fails the backend, as a refusal does: the next one answers. On a device that
/// compiles column blocks, the table's block is also compiled on the device and compared with the CPU's compile (both
/// masks and every word of the matrix): a failure or a difference leaves the backend answering, every block compiled on
/// the CPU, and says why ([`ProbeOutcome::compiles_refused`]).
pub fn probe_device<D: Device>(settings: &Settings) -> ProbeOutcome {
    catch_unwind(AssertUnwindSafe(|| probe::<D>(settings))).unwrap_or_else(|panic| ProbeOutcome {
        adapter: None,
        limits: None,
        ms: 0.0,
        result: Err(format!("the probe panicked ({})", panic_text(&*panic))),
        hint: None,
        compiles_refused: None,
    })
}

fn probe<D: Device>(settings: &Settings) -> ProbeOutcome {
    let start = Instant::now();
    let fail = |adapter, limits, why: String, hint| ProbeOutcome {
        adapter,
        limits,
        ms: start.elapsed().as_secs_f64() * 1e3,
        result: Err(why),
        hint,
        compiles_refused: None,
    };
    if settings.testing.no_adapter {
        let why = "no GPU adapter: the adapter request returned none (a test's switch)";
        return fail(None, None, why.to_string(), None);
    }
    let opened = match D::open(settings) {
        Ok(opened) => opened,
        Err(not) => return fail(not.adapter, not.limits, not.why, None),
    };
    let device = Arc::new(opened.device);
    let (adapter, limits) = (Some(opened.adapter), opened.limits);
    // The probe's table on a backend of its own, outside the budget: the budget is for the tables of the process. Its
    // block is compiled on the CPU, the compile a device's is checked against.
    let trial = Arc::new(DeviceBackend::new(device.clone(), settings.timing, None));
    trial.compile_on_cpu(true);
    let block = match check_answers(&trial) {
        Ok(block) => block,
        Err(why) => {
            let hint = device.hint(&why);
            return fail(adapter, limits, why, hint);
        }
    };
    let compiles_refused = device
        .compiles()
        .then(|| check_compile(&*device, &block).err())
        .flatten();
    // The largest buffer a table allocates, within the budget.
    let largest = device.largest_buffer();
    let largest = settings
        .memory_budget
        .map_or(largest, |budget| budget.min(largest));
    if let Err(why) = device.try_allocate(largest) {
        let why = format!(
            "the device refused a buffer of {largest} bytes, the largest a table binds ({why})"
        );
        let hint = device.hint(&why);
        return fail(adapter, limits, why, hint);
    }
    let backend = Arc::new(DeviceBackend::new(
        device,
        settings.timing,
        settings.memory_budget,
    ));
    if let Some(why) = &compiles_refused {
        backend.refuse_compiles(why.clone());
    }
    ProbeOutcome {
        adapter,
        limits,
        ms: start.elapsed().as_secs_f64() * 1e3,
        result: Ok(Probed::new(backend)),
        hint: None,
        compiles_refused,
    }
}

/// A fixed stream of 32-bit words (the low bits of `lowbias32` of the position and a salt).
fn stream(index: u32, salt: u32) -> u32 {
    let mut x = index ^ salt.wrapping_mul(0x9e37_79b9);
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^ (x >> 16)
}

/// The probe's call: 32 requests to a table of `rows` rows with the profile's magic and the table's setup identifier,
/// their key and selection words from the fixed stream (an answer is a function of a request's bytes alone).
fn probe_call(rows: usize) -> Result<Vec<u8>, String> {
    let id = crate::setup_id(rows).map_err(|e| e.to_string())?;
    let magic = *ipir_sp_client::native_profile(rows, RING)
        .map_err(|e| e.to_string())?
        .request_magic();
    let each = ipir_sp_client::profile::request_bytes(rows);
    let mut call = Vec::with_capacity(PROBE_REQUESTS * each);
    for r in 0..PROBE_REQUESTS {
        call.extend(magic);
        call.extend(id);
        let body = each - 36;
        call.extend((0..body).map(|i| stream((r * each + i) as u32, 2) as u8));
    }
    Ok(call)
}

/// Builds the probe's table on `trial`, answers the probe's call there and on the CPU, and compares the bytes. Gives
/// the table's block, compiled on the CPU.
fn check_answers<D: Device>(trial: &Arc<DeviceBackend<D>>) -> Result<Arc<ServedBlock>, String> {
    let rows = PROBE_ROWS;
    let cells: Vec<u16> = (0..rows * RING)
        .map(|i| stream(i as u32, 1) as u16)
        .collect();
    let backend: Arc<dyn AnswerBackend> = trial.clone();
    let (table, _) = Table::build(rows, 1, vec![cells], backend).map_err(|e| e.to_string())?;
    if table.backend() != D::NAME {
        return Err(table
            .info()
            .backend_reason
            .unwrap_or_else(|| "the probe's table was not placed on the device".to_string()));
    }
    let call = probe_call(rows)?;
    let requests = table.check_call(&call).map_err(|e| e.to_string())?;
    let view = table.view();
    let on_device = trial.answer_encoded(&view, &requests).map_err(|f| f.0)?;
    if on_device.by.is_some() {
        return Err("the probe's call was not answered on the device".to_string());
    }
    let on_cpu = CpuBackend
        .answer_encoded(&view, &requests)
        .map_err(|f| f.0)?;
    if on_device.bodies != on_cpu.bodies {
        let each = on_cpu.bodies.len() / PROBE_REQUESTS;
        let differ = on_device
            .bodies
            .chunks(each)
            .zip(on_cpu.bodies.chunks(each))
            .filter(|(a, b)| a != b)
            .count();
        return Err(format!(
            "answers differ from the CPU's on the probe's table ({differ} of {PROBE_REQUESTS} answers)"
        ));
    }
    Ok(view.blocks()[0].clone())
}

/// Compiles `block`'s cells on `device` (outside any budget, as the probe's table) and compares what it read back with
/// the CPU's compile of the block: both masks and every word of the matrix.
fn check_compile<D: Device>(device: &D, block: &ServedBlock) -> Result<(), String> {
    let rows = block.rows();
    let prep = BuildPrep::for_rows(rows).map_err(|e| e.to_string())?;
    let build = BlockBuild {
        index: block.index(),
        rows,
        cells: block.cells(),
        prep: &prep,
    };
    let built = catch_unwind(AssertUnwindSafe(|| device.compile(&build)))
        .unwrap_or_else(|panic| Err(format!("it panicked ({})", panic_text(&*panic))))
        .map_err(|why| format!("its compile of the probe's block failed ({why})"))?;
    let pre = block.preprocessed();
    let differs = if built.mask != pre.mask() {
        Some("the first mask")
    } else if Some(built.other_mask.as_slice()) != pre.other_mask() {
        Some("the second mask")
    } else if built.matrix != words(block)?.words {
        Some("the compiled matrix")
    } else {
        None
    };
    match differs {
        Some(what) => Err(format!(
            "its compile of the probe's block differs from the CPU's ({what})"
        )),
        None => Ok(()),
    }
}

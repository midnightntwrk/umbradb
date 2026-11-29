//! Which answer backend a process uses: the setting (an ordered list of backends), the probe of each listed backend
//! at the first use, its report, and where a table is placed.
//!
//! A probe proves a backend before any table uses it: for a device backend (`cuda`, `metal`, `wgpu`), it opens the
//! device, answers a call of 32 requests on a small table and compares the bytes with the CPU's (on a device that
//! compiles column blocks, `metal`, also the table's block compiled there against the CPU's compile: a difference
//! leaves every block to the CPU, with a warning), then allocates and frees one buffer of the largest size a table
//! allocates ([`crate::device::probe_device`], the same for every device). The first listed backend that passes is the
//! process's backend; a table is placed on it if it fits, else on the next listed backend that passed and takes it,
//! down to the CPU when the CPU is listed. A known backend this build does not have (`cuda` without the feature
//! `cuda-13` or `cuda-12`; `metal` off macOS or without its feature; `wgpu` without its feature), listed, is reported
//! `not-built`, and the next listed backend is probed.

use crate::backend::{AnswerBackend, CpuBackend, CPU};
use crate::device::{Device, DeviceAnswerBackend, DeviceBackend, ProbeOutcome, Probed};
use crate::Error;
use std::sync::Arc;

/// The name of the native CUDA backend (NVIDIA cards: [`crate::cuda`], built with the Cargo feature `cuda-13` or
/// `cuda-12`; without either its probe answers that it is not built).
pub const CUDA: &str = "cuda";

/// The name of the native Metal backend (Apple GPUs: [`crate::metal`], built on macOS with the Cargo feature `metal`;
/// elsewhere its probe answers that it is not built). It is another backend than `wgpu`, which also reaches Metal on
/// macOS: both can answer in one process, each on its own command queue.
pub const METAL: &str = "metal";

/// The name of the backend that answers on a GPU through `wgpu` (Metal on macOS, Vulkan on Linux).
pub const WGPU: &str = "wgpu";

/// Every backend a setting may name, in the order a server tries them by default: the native backends, then `wgpu`,
/// then the CPU.
pub const KNOWN: [&str; 4] = [CUDA, METAL, WGPU, CPU];

/// The known names as a sentence's list: `cuda, metal, wgpu and cpu`.
fn known_listed() -> String {
    let (last, rest) = KNOWN.split_last().expect("KNOWN is not empty");
    format!("{} and {last}", rest.join(", "))
}

/// The PCI vendor number of NVIDIA, as an adapter reports it.
pub const NVIDIA_VENDOR: u32 = 0x10de;

/// How a process picks and uses its answer backends.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
    /// The backends to try, in order; `None` is `cuda,metal,wgpu,cpu` ([`KNOWN`]). When every listed backend fails
    /// its probe the process has none and refuses to build tables; a table no listed backend takes is refused. Listing
    /// `cpu` last is what makes both impossible. A list of one backend forces it (strict); one backend and then `cpu`
    /// forces it where it passes.
    pub order: Option<Vec<String>>,
    /// Bytes the add-on may hold on a device for all its tables, each with the scratch of one call of 32 requests;
    /// `None`: only the device's limits and its refusals decide.
    pub memory_budget: Option<u64>,
    /// Times each call on the device (timestamp queries), for the timing code; off in a server.
    pub timing: bool,
    /// Switches for tests only; a server leaves them off.
    pub testing: Testing,
}

/// Switches that make the failures of a device happen on any machine. For tests only. `no_adapter` is honoured by the
/// probe every device backend shares, `kernel_fault` by each device backend's kernels; the other three are the `wgpu`
/// backend's own. (The faults a test injects into a backend that passed, [`crate::device::Fault`], are the shared
/// layer's too.)
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Testing {
    /// The adapter request returns none, as on a host without a GPU: every listed device backend fails its probe.
    pub no_adapter: bool,
    /// A software adapter (llvmpipe, lavapipe, SwiftShader) may be picked, so the kernels can be checked where no GPU
    /// exists.
    pub allow_software: bool,
    /// One constant of one kernel changed (the answer's rounding), so answers differ from the CPU's.
    pub kernel_fault: bool,
    /// The largest buffer a table binds, smaller than the device's limit, so tables are cut into more chunks.
    pub chunk_bytes: Option<u64>,
    /// The device is opened with its buffers limited to this many bytes while tables are still laid out and staged for
    /// the adapter's limits, so the device itself refuses a buffer the code asks for (a refusal as a card short of
    /// memory gives).
    pub device_buffer_bytes: Option<u64>,
}

impl Settings {
    /// Whether `other` asks for the same probe: the same backends in the same order (a setting that names the default
    /// list is the same as one that leaves it out), the same budget, timing and test switches.
    pub fn is_same(&self, other: &Settings) -> bool {
        let order = |s: &Settings| s.order().ok();
        order(self) == order(other)
            && self.memory_budget == other.memory_budget
            && self.timing == other.timing
            && self.testing == other.testing
    }

    /// The backends to try, in order, checked: known names, no repeats, at least one.
    pub fn order(&self) -> Result<Vec<String>, Error> {
        let order = self
            .order
            .clone()
            .unwrap_or_else(|| KNOWN.iter().map(|name| name.to_string()).collect());
        if order.is_empty() {
            return Err(Error::invalid(format!(
                "the answer backends' setting lists at least one backend ({})",
                KNOWN.join(", ")
            )));
        }
        for (i, name) in order.iter().enumerate() {
            if !KNOWN.contains(&name.as_str()) {
                return Err(Error::invalid(format!(
                    "the answer backends' setting names no answer backend {name:?}: it may list {}",
                    known_listed()
                )));
            }
            if order[..i].contains(name) {
                return Err(Error::invalid(format!(
                    "the answer backends' setting lists {name} twice"
                )));
            }
        }
        if self.memory_budget == Some(0) {
            return Err(Error::invalid(
                "a device memory budget is a number of bytes above 0",
            ));
        }
        Ok(order)
    }
}

/// What a backend is in a process, after the probe.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackendState {
    /// Passed its probe, and the first listed that did: the process's backend.
    Picked,
    /// Passed its probe after the picked one: tables that do not fit the picked one go to it.
    Usable,
    /// Listed, and failed its probe.
    Failed,
    /// Listed, but this build does not have it.
    NotBuilt,
    /// Not in the setting: not probed, no device opened.
    NotListed,
    /// Passed its probe, then its device was lost while the process ran: no table is placed on it until the process
    /// restarts.
    Lost,
}

impl BackendState {
    /// `picked`, `usable`, `failed`, `not-built` or `not-listed`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Picked => "picked",
            Self::Usable => "usable",
            Self::Failed => "failed",
            Self::NotBuilt => "not-built",
            Self::NotListed => "not-listed",
            Self::Lost => "lost",
        }
    }
}

/// A device's limits that decide how tables are laid out on it, as the `wgpu` backend reports them; another device
/// backend reports its own in its probe ([`crate::device::Opened::limits`]), or none.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeviceLimits {
    pub max_buffer_size: u64,
    pub max_storage_buffer_binding_size: u64,
    /// Whether the device times its work (timestamp queries).
    pub timestamps: bool,
}

/// One backend in the probe's report.
#[derive(Clone, Debug, PartialEq)]
pub struct BackendReport {
    pub name: String,
    pub state: BackendState,
    /// Why it failed, is not built or not listed; for a picked or usable device, what it is.
    pub reason: Option<String>,
    /// The adapter it opened (name, kind, API).
    pub adapter: Option<String>,
    pub limits: Option<DeviceLimits>,
    /// How long its probe took.
    pub probe_ms: Option<f64>,
}

/// What the probe found, kept for the process.
#[derive(Clone, Debug, PartialEq)]
pub struct ProbeReport {
    /// The setting's backends, in order.
    pub order: Vec<String>,
    /// The process's backend, if a listed backend passed.
    pub picked: Option<String>,
    pub memory_budget: Option<u64>,
    /// Every known backend, in the default order.
    pub backends: Vec<BackendReport>,
    /// What an operator should read, one line each: the backend picked, each listed backend that failed and why, and
    /// what to check on the card without resizable BAR.
    pub log: Vec<String>,
    /// The lines of `log` that are warnings (a listed backend failed).
    pub warnings: Vec<String>,
}

impl ProbeReport {
    /// One line a backend: `name: state (reason)`, joined by `; `.
    pub fn summary(&self) -> String {
        self.backends
            .iter()
            .map(|b| match &b.reason {
                Some(reason) => format!("{}: {} ({reason})", b.name, b.state.name()),
                None => format!("{}: {}", b.name, b.state.name()),
            })
            .collect::<Vec<_>>()
            .join("; ")
    }

    /// The report of backend `name`.
    pub fn backend(&self, name: &str) -> Option<&BackendReport> {
        self.backends.iter().find(|b| b.name == name)
    }
}

/// The answer backends of a process: the probe's report and the backends that passed, in the setting's order.
pub struct Backends {
    settings: Settings,
    report: ProbeReport,
    usable: Vec<Arc<dyn AnswerBackend>>,
    /// The device backends that passed, in the setting's order: each by its name.
    devices: Vec<Probed>,
}

/// The probe of device backend `name` in this build, or why this build does not have it.
#[cfg_attr(
    not(any(
        feature = "cuda",
        feature = "wgpu",
        all(feature = "metal", target_os = "macos")
    )),
    allow(unused_variables)
)]
fn probe_device(name: &str, settings: &Settings) -> Result<ProbeOutcome, &'static str> {
    match name {
        #[cfg(feature = "cuda")]
        CUDA => Ok(crate::device::probe_device::<crate::cuda::Cuda>(settings)),
        #[cfg(not(feature = "cuda"))]
        CUDA => Err("this add-on was built without the Cargo feature `cuda-13` or `cuda-12`"),
        #[cfg(all(feature = "metal", target_os = "macos"))]
        METAL => Ok(crate::device::probe_device::<crate::metal::Metal>(settings)),
        #[cfg(all(not(feature = "metal"), target_os = "macos"))]
        METAL => Err("this add-on was built without the Cargo feature `metal`"),
        #[cfg(not(target_os = "macos"))]
        METAL => Err("this add-on has no Metal backend"),
        #[cfg(feature = "wgpu")]
        WGPU => Ok(crate::device::probe_device::<crate::gpu::Wgpu>(settings)),
        #[cfg(not(feature = "wgpu"))]
        WGPU => Err("this add-on was built without the Cargo feature `wgpu`"),
        _ => unreachable!("checked by Settings::order"),
    }
}

impl Backends {
    /// Probes every backend `settings` lists, in its order. Fails only on a setting that names an unknown backend or
    /// lists one twice; a probe that fails is in the report, and a process where none passed has no backend
    /// ([`Backends::picked`] is `None`, and [`Backends::placement`] refuses).
    pub fn probe(settings: Settings) -> Result<Self, Error> {
        let order = settings.order()?;
        let mut reports: Vec<BackendReport> = KNOWN
            .iter()
            .map(|name| BackendReport {
                name: name.to_string(),
                state: BackendState::NotListed,
                reason: Some("not in the answer backends' setting".to_string()),
                adapter: None,
                limits: None,
                probe_ms: None,
            })
            .collect();
        let mut usable: Vec<Arc<dyn AnswerBackend>> = Vec::new();
        let mut devices = Vec::new();
        let mut log = Vec::new();
        let mut warnings = Vec::new();
        for name in &order {
            let report = reports
                .iter_mut()
                .find(|r| &r.name == name)
                .expect("the setting's names are known");
            if name == CPU {
                report.state = BackendState::Usable;
                report.reason = Some("answers on this machine's cores".to_string());
                usable.push(Arc::new(CpuBackend));
                continue;
            }
            let outcome = match probe_device(name, &settings) {
                Ok(outcome) => outcome,
                Err(not_built) => {
                    report.state = BackendState::NotBuilt;
                    report.reason = Some(not_built.to_string());
                    continue;
                }
            };
            report.adapter = outcome.adapter;
            report.limits = outcome.limits;
            report.probe_ms = Some(outcome.ms);
            match outcome.result {
                Ok(probed) => {
                    report.state = BackendState::Usable;
                    report.reason = None;
                    if let Some(why) = outcome.compiles_refused {
                        let line = format!(
                            "the {name} answer backend compiles no column block on its device: {why}; the CPU \
                             compiles them"
                        );
                        log.push(line.clone());
                        warnings.push(line);
                    }
                    usable.push(probed.answers());
                    devices.push(probed);
                }
                Err(why) => {
                    report.state = BackendState::Failed;
                    let line = format!("the {name} answer backend failed its probe: {why}");
                    log.push(line.clone());
                    warnings.push(line);
                    if let Some(hint) = outcome.hint {
                        log.push(hint.clone());
                        warnings.push(hint);
                    }
                    report.reason = Some(why);
                }
            }
        }
        let picked = usable.first().map(|b| b.name().to_string());
        match &picked {
            Some(name) => {
                let report = reports
                    .iter_mut()
                    .find(|r| &r.name == name)
                    .expect("a usable backend is known");
                report.state = BackendState::Picked;
                let on = report
                    .adapter
                    .as_ref()
                    .map(|adapter| format!(" on {adapter}"))
                    .unwrap_or_default();
                log.insert(
                    0,
                    format!(
                        "IPIR+SP answers are made by the {name} backend{on} (setting {})",
                        order.join(",")
                    ),
                );
            }
            None => {
                let line = format!(
                    "no IPIR+SP answer backend of the setting {} passed its probe",
                    order.join(",")
                );
                log.insert(0, line.clone());
                warnings.insert(0, line);
            }
        }
        Ok(Self {
            report: ProbeReport {
                order,
                picked,
                memory_budget: settings.memory_budget,
                backends: reports,
                log,
                warnings,
            },
            settings,
            usable,
            devices,
        })
    }

    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// What the probe found, as it found it.
    pub fn report(&self) -> &ProbeReport {
        &self.report
    }

    /// What the probe found, with what happened since: a backend whose device was lost is `lost`, with the reason, the
    /// process's backend is then the next one that passed (`picked`), and the log and the warnings say it, with what
    /// brings the device back (a restart).
    pub fn report_now(&self) -> ProbeReport {
        let mut report = self.report.clone();
        let mut picked_lost = false;
        for backend in &self.usable {
            for error in backend.device_errors() {
                report.log.push(format!(
                    "the {} answer backend's device reported an error outside any table's work, which failed no \
                     table: {error}",
                    backend.name()
                ));
            }
            let Some(why) = backend.lost() else { continue };
            let name = backend.name();
            if let Some(entry) = report.backends.iter_mut().find(|b| b.name == name) {
                entry.state = BackendState::Lost;
                entry.reason = Some(why.clone());
            }
            picked_lost |= report.picked.as_deref() == Some(name);
            let line = format!(
                "the {name} answer backend's device was lost ({why}): its tables and every table built later are \
                 answered by the next backend; a restart of the process brings the device back"
            );
            report.log.push(line.clone());
            report.warnings.push(line);
        }
        if picked_lost {
            // The next backend of the setting that passed, in the setting's order.
            let next = report
                .order
                .iter()
                .find(|name| {
                    report
                        .backends
                        .iter()
                        .any(|b| &b.name == *name && b.state == BackendState::Usable)
                })
                .cloned();
            if let Some(name) = &next {
                if let Some(entry) = report.backends.iter_mut().find(|b| &b.name == name) {
                    entry.state = BackendState::Picked;
                }
            }
            report.picked = next;
        }
        report
    }

    /// The process's backend, if one passed its probe.
    pub fn picked(&self) -> Option<&str> {
        self.report.picked.as_deref()
    }

    /// Where a table goes: the backends that passed, in the setting's order, from the process's backend (or from
    /// `first`, a backend the build names) on. A table is placed on the first of them that takes it. Refused when no
    /// backend passed ([`crate::ErrorKind::Unavailable`]), or when `first` is unknown or did not pass
    /// ([`crate::ErrorKind::Invalid`]).
    pub fn placement(&self, first: Option<&str>) -> Result<Vec<Arc<dyn AnswerBackend>>, Error> {
        if self.usable.is_empty() {
            return Err(Error::unavailable(format!(
                "no IPIR+SP answer backend of the setting {} passed its probe: {}",
                self.report.order.join(","),
                self.report.summary()
            )));
        }
        let start = match first {
            None => 0,
            Some(name) => {
                let Some(report) = self.report.backend(name) else {
                    return Err(Error::invalid(format!(
                        "this add-on has no answer backend {name:?}; it knows {}",
                        KNOWN.join(", ")
                    )));
                };
                self.usable
                    .iter()
                    .position(|b| b.name() == name)
                    .ok_or_else(|| {
                        Error::invalid(format!(
                            "the answer backend {name:?} is not usable in this process: {}{}",
                            report.state.name(),
                            report
                                .reason
                                .as_ref()
                                .map(|r| format!(" ({r})"))
                                .unwrap_or_default()
                        ))
                    })?
            }
        };
        Ok(self.usable[start..].to_vec())
    }

    /// Bytes held on devices for every table, by all the backends that passed, each counting its own.
    pub fn device_bytes(&self) -> u64 {
        self.devices
            .iter()
            .map(|device| device.backend().total_device_bytes())
            .sum()
    }

    /// The device backends that passed their probes, in the setting's order.
    pub fn devices(&self) -> impl Iterator<Item = &Arc<dyn DeviceAnswerBackend>> {
        self.devices.iter().map(Probed::backend)
    }

    /// Device backend `name`, if it passed its probe: its bytes and the shared layer's hooks (for tests).
    pub fn device(&self, name: &str) -> Option<&Arc<dyn DeviceAnswerBackend>> {
        self.devices().find(|device| device.name() == name)
    }

    /// The device backend over `D`, if it passed its probe, as its own type (for its own hooks).
    pub fn device_of<D: Device>(&self) -> Option<&Arc<DeviceBackend<D>>> {
        self.devices.iter().find_map(Probed::own::<D>)
    }

    /// The `wgpu` backend, if it passed its probe (for the tests' failure hooks and the timing code).
    #[cfg(feature = "wgpu")]
    pub fn wgpu(&self) -> Option<&Arc<crate::gpu::WgpuBackend>> {
        self.device_of::<crate::gpu::Wgpu>()
    }

    /// The `cuda` backend, if it passed its probe (for its own hooks).
    #[cfg(feature = "cuda")]
    pub fn cuda(&self) -> Option<&Arc<crate::cuda::CudaBackend>> {
        self.device_of::<crate::cuda::Cuda>()
    }

    /// The `metal` backend, if it passed its probe (for its own hooks).
    #[cfg(all(feature = "metal", target_os = "macos"))]
    pub fn metal(&self) -> Option<&Arc<crate::metal::MetalBackend>> {
        self.device_of::<crate::metal::Metal>()
    }
}

/// The line to log when `wgpu` refuses a buffer on an adapter of PCI vendor `vendor` driven through `api`
/// (`Vulkan`, `Metal`, …), with `error` the refusal: on an NVIDIA card under Vulkan that refused for memory, resizable
/// BAR is likely off. `None` for any other adapter, API or error.
pub fn resizable_bar_hint(vendor: u32, api: &str, error: &str) -> Option<String> {
    let lower = error.to_ascii_lowercase();
    let memory = [
        "out of memory",
        "budget",
        "outofmemory",
        "out_of_device_memory",
    ]
    .iter()
    .any(|needle| lower.contains(needle));
    if vendor != NVIDIA_VENDOR || !api.eq_ignore_ascii_case("vulkan") || !memory {
        return None;
    }
    Some(format!(
        "wgpu refused a buffer on this NVIDIA card under Vulkan ({error}): resizable BAR is likely off. Check it with \
         `nvidia-smi -q -d MEMORY`: a BAR1 total below the framebuffer's total means it is off; turn it on in the \
         firmware's settings. The cuda backend does not have this problem. For a developer, a Vulkan layer that hides \
         VK_EXT_memory_budget (the IPIR benchmark repository's tools/hide-memory-budget-layer/) is a manual \
         workaround; this add-on neither ships nor loads it"
    ))
}

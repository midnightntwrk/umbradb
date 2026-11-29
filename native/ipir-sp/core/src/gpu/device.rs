//! The GPU device of a process, opened once through `wgpu`, and its compiled kernels.

use super::build::BuildCache;
use super::build_kernels::{INVOCATIONS, WORKGROUP_STORAGE};
use super::kernels::{self, PARAMS_BYTES, WORKGROUP};
use crate::probe::{DeviceLimits, Testing};
use std::cell::Cell;
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Wake, Waker};

/// The largest buffer a table binds to one kernel, whatever the device allows: a table's cells and matrices are cut
/// into chunks of at most this many bytes.
pub const BINDING_CAP: u64 = 1 << 30;

struct ThreadWaker(std::thread::Thread);

impl Wake for ThreadWaker {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

/// Runs a future of `wgpu` to its end on this thread. On native backends they end when the device is polled or at
/// once.
pub fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    let waker = Waker::from(Arc::new(ThreadWaker(std::thread::current())));
    let mut context = Context::from_waker(&waker);
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        std::thread::park();
    }
}

/// The kernels compiled for a device.
pub struct Pipelines {
    pub upload_cells: wgpu::ComputePipeline,
    pub upload_matrix: wgpu::ComputePipeline,
    pub unpack_query: wgpu::ComputePipeline,
    pub unpack_key: wgpu::ComputePipeline,
    /// The first pass for 1 and for 2 requests an invocation.
    pub scan: [wgpu::ComputePipeline; 2],
    /// The packing for 1 and for 2 requests an invocation.
    pub pack: [wgpu::ComputePipeline; 2],
    pub finish_answer: wgpu::ComputePipeline,
    pub finish_words: wgpu::ComputePipeline,
}

/// The process's GPU: one high-performance adapter, opened with its largest storage-buffer binding and buffer sizes,
/// the workgroups a column block's compile needs when it has them, and timestamp queries when it has them.
pub struct Gpu {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub info: wgpu::AdapterInfo,
    pub limits: wgpu::Limits,
    pub timestamps: bool,
    /// Whether the device was opened with the workgroups of a column block's compile ([`block_build_limits`]), or why
    /// not: then it compiles no block.
    pub build_limits: Result<(), String>,
    /// The block build's kernels and the buffers kept between compiles.
    pub(super) build: BuildCache,
    lost: Arc<Mutex<Option<String>>>,
    /// Errors the device reported outside an error scope, by the table whose work raised them, if known.
    uncaptured: Arc<Mutex<Uncaptured>>,
    pipelines: Mutex<HashMap<bool, Arc<Pipelines>>>,
}

/// For tests only: devices opened from now on take their adapter's compute limits as WebGPU's defaults (256
/// invocations a workgroup, 16 KB of workgroup memory), as an adapter without a column block's workgroups offers them.
static DEFAULT_COMPUTE_LIMITS: AtomicBool = AtomicBool::new(false);

/// For tests only: devices opened from now on in this process take their adapter's compute limits as WebGPU's
/// defaults, so they compile no column block (a device opened before keeps its limits).
#[doc(hidden)]
pub fn take_compute_limits_as_defaults() {
    DEFAULT_COMPUTE_LIMITS.store(true, Ordering::SeqCst);
}

/// Whether an adapter offering `offered` runs a column block's compile: 1,024 invocations a workgroup, 1,024 on x, and
/// 32 KB of workgroup memory (the benchmark's `BLOCK_BUILD_LIMITS`). Why not, when it does not.
pub fn block_build_limits(offered: &wgpu::Limits) -> Result<(), String> {
    let short: Vec<String> = [
        (
            "invocations a workgroup",
            offered.max_compute_invocations_per_workgroup,
            INVOCATIONS,
        ),
        (
            "invocations of a workgroup on x",
            offered.max_compute_workgroup_size_x,
            INVOCATIONS,
        ),
        (
            "bytes of workgroup memory",
            offered.max_compute_workgroup_storage_size,
            WORKGROUP_STORAGE,
        ),
    ]
    .into_iter()
    .filter(|&(_, have, need)| have < need)
    .map(|(what, have, need)| format!("{have} {what} where it needs {need}"))
    .collect();
    if short.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "the adapter offers a column block's compile {}",
            short.join(", ")
        ))
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

thread_local! {
    /// The table whose work this thread is doing on the device, if any: an error the device reports outside an error
    /// scope is that table's.
    static WORKING_FOR: Cell<Option<u64>> = const { Cell::new(None) };
}

/// The calling thread works for table `table` on the device until this is dropped ([`working_for`]).
pub struct WorkingFor(Option<u64>);

/// Marks the calling thread as working for table `table` on the device, until the guard is dropped.
pub fn working_for(table: u64) -> WorkingFor {
    WorkingFor(WORKING_FOR.with(|current| current.replace(Some(table))))
}

impl Drop for WorkingFor {
    fn drop(&mut self) {
        WORKING_FOR.with(|current| current.set(self.0));
    }
}

/// The most errors outside a scope kept: unread ones of tables, and the latest raised outside any table's work.
const UNCAPTURED_KEPT: usize = 16;

/// Errors the device reported outside an error scope.
#[derive(Default)]
struct Uncaptured {
    /// Raised while working for a table, by table: taken by that table's next call.
    tables: Vec<(u64, String)>,
    /// Raised outside any table's work: they fail no table; the latest are kept for the operator's report.
    none: std::collections::VecDeque<String>,
}

/// A device opened, or why none was.
type Opened = Result<Arc<Gpu>, String>;

/// How a device was opened: whether a software adapter was allowed, the buffer limit a test set, and whether a test
/// took the adapter's compute limits as the defaults.
type OpenedAs = (bool, Option<u64>, bool);

/// The devices opened in this process, by how they were opened: a process opens one device (tests may open others).
static OPENED: Mutex<Vec<(OpenedAs, Opened)>> = Mutex::new(Vec::new());

/// The process's GPU, opened at the first call. Fails with the reason when there is no adapter, when the only one is
/// a software adapter (unless `testing.allow_software`), or when the adapter gives no device;
/// `testing.device_buffer_bytes` opens a device of its own that refuses larger buffers. (`testing.no_adapter` is the
/// shared probe's: it opens no device.)
pub fn open(testing: &Testing) -> Opened {
    let defaults = DEFAULT_COMPUTE_LIMITS.load(Ordering::SeqCst);
    let key = (
        testing.allow_software,
        testing.device_buffer_bytes,
        defaults,
    );
    let mut opened = lock(&OPENED);
    if let Some((_, result)) = opened.iter().find(|(as_, _)| *as_ == key) {
        return result.clone();
    }
    let result = Gpu::open(
        testing.allow_software,
        testing.device_buffer_bytes,
        defaults,
    )
    .map(Arc::new);
    opened.push((key, result.clone()));
    result
}

/// An adapter in a few words: its name, its kind and its API (`Apple M4 Max, integrated GPU, Metal`).
pub fn describe(info: &wgpu::AdapterInfo) -> String {
    let kind = match info.device_type {
        wgpu::DeviceType::IntegratedGpu => "integrated GPU",
        wgpu::DeviceType::DiscreteGpu => "discrete GPU",
        wgpu::DeviceType::VirtualGpu => "virtual GPU",
        wgpu::DeviceType::Cpu => "software adapter",
        wgpu::DeviceType::Other => "GPU",
    };
    format!("{}, {kind}, {}", info.name, api(info))
}

/// The adapter's API as a word (`Metal`, `Vulkan`).
pub fn api(info: &wgpu::AdapterInfo) -> String {
    format!("{:?}", info.backend)
}

impl Gpu {
    fn open(
        allow_software: bool,
        buffer_bytes: Option<u64>,
        default_compute: bool,
    ) -> Result<Self, String> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::METAL | wgpu::Backends::VULKAN,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            apply_limit_buckets: false,
        }))
        .map_err(|e| format!("no GPU adapter ({e})"))?;
        let info = adapter.get_info();
        if info.device_type == wgpu::DeviceType::Cpu && !allow_software {
            return Err(format!(
                "the only adapter is a software one ({}): the CPU backend answers faster than an emulated GPU",
                describe(&info)
            ));
        }
        let mut offered = adapter.limits();
        let defaults = wgpu::Limits::downlevel_defaults();
        if default_compute {
            offered.max_compute_invocations_per_workgroup =
                defaults.max_compute_invocations_per_workgroup;
            offered.max_compute_workgroup_size_x = defaults.max_compute_workgroup_size_x;
            offered.max_compute_workgroup_storage_size =
                defaults.max_compute_workgroup_storage_size;
        }
        // The answers' kernels need the defaults; a column block's compile needs larger workgroups, asked for only when
        // the adapter has them.
        let build_limits = block_build_limits(&offered);
        let mut limits = wgpu::Limits {
            max_buffer_size: offered.max_buffer_size,
            max_storage_buffer_binding_size: offered.max_storage_buffer_binding_size,
            ..defaults
        };
        if build_limits.is_ok() {
            limits.max_compute_invocations_per_workgroup = INVOCATIONS;
            limits.max_compute_workgroup_size_x = INVOCATIONS;
            limits.max_compute_workgroup_storage_size = WORKGROUP_STORAGE;
        }
        let timestamps = adapter.features().contains(wgpu::Features::TIMESTAMP_QUERY);
        // A test's limit is the device's only: the tables are still laid out for `limits`.
        let required = match buffer_bytes {
            Some(bytes) => wgpu::Limits {
                max_buffer_size: limits.max_buffer_size.min(bytes),
                max_storage_buffer_binding_size: limits.max_storage_buffer_binding_size.min(bytes),
                ..limits.clone()
            },
            None => limits.clone(),
        };
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("IPIR+SP answers"),
            required_features: if timestamps {
                wgpu::Features::TIMESTAMP_QUERY
            } else {
                wgpu::Features::empty()
            },
            required_limits: required,
            ..Default::default()
        }))
        .map_err(|e| format!("the adapter {} gave no device ({e})", describe(&info)))?;
        let lost = Arc::new(Mutex::new(None));
        let uncaptured = Arc::new(Mutex::new(Uncaptured::default()));
        {
            let lost = lost.clone();
            device.set_device_lost_callback(move |reason, message| {
                *lock(&lost) = Some(format!("the device was lost ({reason:?}: {message})"));
            });
            let uncaptured = uncaptured.clone();
            // Called on the thread whose work raised the error: the table it works for, if any, is the error's.
            device.on_uncaptured_error(Arc::new(move |error: wgpu::Error| {
                let table = WORKING_FOR.with(Cell::get);
                let mut errors = lock(&uncaptured);
                match table {
                    Some(table) if errors.tables.len() < UNCAPTURED_KEPT => {
                        errors.tables.push((table, error.to_string()))
                    }
                    Some(_) => {}
                    None => {
                        if errors.none.len() == UNCAPTURED_KEPT {
                            errors.none.pop_front();
                        }
                        errors.none.push_back(error.to_string());
                    }
                }
            }));
        }
        Ok(Self {
            device,
            queue,
            info,
            limits,
            timestamps,
            build_limits,
            build: BuildCache::default(),
            lost,
            uncaptured,
            pipelines: Mutex::new(HashMap::new()),
        })
    }

    pub fn describe(&self) -> String {
        describe(&self.info)
    }

    pub fn device_limits(&self) -> DeviceLimits {
        DeviceLimits {
            max_buffer_size: self.limits.max_buffer_size,
            max_storage_buffer_binding_size: self.limits.max_storage_buffer_binding_size,
            timestamps: self.timestamps,
        }
    }

    /// The largest buffer a table binds: the device's limits, at most [`BINDING_CAP`].
    pub fn binding_limit(&self) -> u64 {
        self.limits
            .max_storage_buffer_binding_size
            .min(self.limits.max_buffer_size)
            .min(BINDING_CAP)
    }

    /// Fails if the device was lost.
    pub fn check_lost(&self) -> Result<(), String> {
        match lock(&self.lost).clone() {
            Some(why) => Err(why),
            None => Ok(()),
        }
    }

    /// The kernels for this device, compiled once (`fault`: the probe's negative control, one constant changed).
    pub fn pipelines(&self, fault: bool) -> Result<Arc<Pipelines>, String> {
        let mut compiled = lock(&self.pipelines);
        if let Some(pipelines) = compiled.get(&fault) {
            return Ok(pipelines.clone());
        }
        let pipelines = Arc::new(self.compile(fault)?);
        compiled.insert(fault, pipelines.clone());
        Ok(pipelines)
    }

    fn compile(&self, fault: bool) -> Result<Pipelines, String> {
        let mut made = scoped(self, || {
            kernels::all(fault)
                .into_iter()
                .map(|kernel| {
                    let module = self
                        .device
                        .create_shader_module(wgpu::ShaderModuleDescriptor {
                            label: Some(&kernel.label),
                            source: wgpu::ShaderSource::Wgsl(kernel.wgsl.into()),
                        });
                    self.device
                        .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                            label: Some(&kernel.label),
                            layout: None,
                            module: &module,
                            entry_point: Some(kernel.entry),
                            compilation_options: Default::default(),
                            cache: None,
                        })
                })
                .collect::<Vec<_>>()
        })
        .map_err(|e| format!("the kernels did not compile ({e})"))?
        .into_iter();
        // In the order of kernels::all: the uploads, the unpacking, then the first pass and the packing for 1 request
        // an invocation, then for 2, then the two finishes.
        let mut next = || made.next().expect("kernels::all gives 10 kernels");
        let (upload_cells, upload_matrix, unpack_query, unpack_key) =
            (next(), next(), next(), next());
        let (scan1, pack1, scan2, pack2) = (next(), next(), next(), next());
        let (finish_answer, finish_words) = (next(), next());
        Ok(Pipelines {
            upload_cells,
            upload_matrix,
            unpack_query,
            unpack_key,
            scan: [scan1, scan2],
            pack: [pack1, pack2],
            finish_answer,
            finish_words,
        })
    }

    /// A compute pipeline of `entry` in `wgsl`, its layout the shader's own. Errors go to the error scope around it.
    pub fn compute_pipeline(&self, label: &str, wgsl: &str, entry: &str) -> wgpu::ComputePipeline {
        let module = self
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(label),
                source: wgpu::ShaderSource::Wgsl(wgsl.into()),
            });
        self.device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(label),
                layout: None,
                module: &module,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            })
    }

    /// A buffer of `size` bytes (at least 4).
    pub fn buffer(&self, label: &str, size: u64, usage: wgpu::BufferUsages) -> wgpu::Buffer {
        self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: size.max(4),
            usage,
            mapped_at_creation: false,
        })
    }

    /// A buffer holding `contents` (a whole number of 4-byte words), written through the queue: a buffer the device
    /// refuses is an error of the error scope around it, not a panic (a buffer mapped at its creation would panic).
    pub fn filled(&self, label: &str, contents: &[u8], usage: wgpu::BufferUsages) -> wgpu::Buffer {
        let buffer = self.buffer(
            label,
            contents.len() as u64,
            usage | wgpu::BufferUsages::COPY_DST,
        );
        self.queue.write_buffer(&buffer, 0, contents);
        buffer
    }

    /// A kernel's parameters: up to 16 words, the rest zeros.
    pub fn params(&self, words: &[u64]) -> wgpu::Buffer {
        let mut data = [0u32; (PARAMS_BYTES / 4) as usize];
        for (slot, &word) in data.iter_mut().zip(words) {
            *slot = u32::try_from(word).expect("a kernel's parameter fits 32 bits");
        }
        self.filled(
            "IPIR+SP parameters",
            bytemuck::cast_slice(&data),
            wgpu::BufferUsages::UNIFORM,
        )
    }

    /// One compute pass of `pipeline` over `invocations`, its buffers bound in order.
    pub fn dispatch(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        pipeline: &wgpu::ComputePipeline,
        buffers: &[&wgpu::Buffer],
        invocations: u64,
        timestamp_writes: Option<wgpu::ComputePassTimestampWrites<'_>>,
    ) {
        let layout = pipeline.get_bind_group_layout(0);
        let entries: Vec<wgpu::BindGroupEntry<'_>> = buffers
            .iter()
            .enumerate()
            .map(|(binding, buffer)| wgpu::BindGroupEntry {
                binding: binding as u32,
                resource: buffer.as_entire_binding(),
            })
            .collect();
        let bind = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &layout,
            entries: &entries,
        });
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: None,
            timestamp_writes,
        });
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &bind, &[]);
        let (x, y) = grid(
            invocations,
            u64::from(self.limits.max_compute_workgroups_per_dimension),
        );
        pass.dispatch_workgroups(x, y, 1);
    }

    /// Allocates a buffer of `size` bytes and frees it: whether the device takes a buffer that large now.
    pub fn try_allocate(&self, size: u64) -> Result<(), String> {
        let buffer = scoped(self, || {
            self.buffer("IPIR+SP probe", size, wgpu::BufferUsages::STORAGE)
        })?;
        buffer.destroy();
        Ok(())
    }

    /// Errors the device reported outside an error scope while working for table `table`, taken.
    pub fn take_uncaptured_for(&self, table: u64) -> Vec<String> {
        let mut errors = lock(&self.uncaptured);
        let (mine, others): (Vec<_>, Vec<_>) =
            errors.tables.drain(..).partition(|(t, _)| *t == table);
        errors.tables = others;
        mine.into_iter().map(|(_, error)| error).collect()
    }

    /// The latest errors the device reported outside an error scope and outside any table's work: they fail no table.
    pub fn unattributed(&self) -> Vec<String> {
        lock(&self.uncaptured).none.iter().cloned().collect()
    }

    /// For tests only: a buffer larger than the device allows, made outside any error scope, so the device reports an
    /// error through its handler for errors outside a scope.
    pub fn provoke_uncaptured_error(&self) {
        let _ = self.buffer(
            "IPIR+SP refused on purpose",
            self.limits.max_buffer_size.saturating_add(4),
            wgpu::BufferUsages::STORAGE,
        );
    }
}

/// Workgroups for `invocations` over two grid dimensions when one is not enough.
pub fn grid(invocations: u64, per_dimension: u64) -> (u32, u32) {
    let groups = invocations.div_ceil(u64::from(WORKGROUP)).max(1);
    if groups <= per_dimension {
        (groups as u32, 1)
    } else {
        (per_dimension as u32, groups.div_ceil(per_dimension) as u32)
    }
}

/// Runs `body` inside error scopes on this thread (out of memory, validation, internal) and fails with the first
/// error the device reports for it.
pub fn scoped<T>(gpu: &Gpu, body: impl FnOnce() -> T) -> Result<T, String> {
    gpu.check_lost()?;
    let memory = gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
    let validation = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let internal = gpu.device.push_error_scope(wgpu::ErrorFilter::Internal);
    let value = body();
    let errors = [
        block_on(internal.pop()),
        block_on(validation.pop()),
        block_on(memory.pop()),
    ];
    match errors.into_iter().flatten().next() {
        Some(error) => Err(match &error {
            wgpu::Error::OutOfMemory { .. } => format!("out of memory: {error}"),
            _ => error.to_string(),
        }),
        None => gpu.check_lost().map(|()| value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_column_blocks_compile_needs_workgroups_of_1024_and_32_kb() {
        let defaults = wgpu::Limits::downlevel_defaults();
        let why = block_build_limits(&defaults).unwrap_err();
        assert_eq!(
            why,
            format!(
                "the adapter offers a column block's compile 256 invocations a workgroup where it needs 1024, 256 \
                 invocations of a workgroup on x where it needs 1024, {} bytes of workgroup memory where it needs 32768",
                defaults.max_compute_workgroup_storage_size
            )
        );
        let enough = wgpu::Limits {
            max_compute_invocations_per_workgroup: 1024,
            max_compute_workgroup_size_x: 1024,
            max_compute_workgroup_storage_size: 32768,
            ..defaults.clone()
        };
        assert_eq!(block_build_limits(&enough), Ok(()));
        let short = wgpu::Limits {
            max_compute_workgroup_storage_size: 32767,
            ..enough
        };
        assert_eq!(
            block_build_limits(&short).unwrap_err(),
            "the adapter offers a column block's compile 32767 bytes of workgroup memory where it needs 32768"
        );
    }
}

//! The GPU device of a process, opened once through `wgpu`, and its compiled kernels.

use super::kernels::{self, PARAMS_BYTES, WORKGROUP};
use crate::probe::{DeviceLimits, Testing};
use std::collections::HashMap;
use std::future::Future;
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
/// and timestamp queries when it has them.
pub struct Gpu {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub info: wgpu::AdapterInfo,
    pub limits: wgpu::Limits,
    pub timestamps: bool,
    lost: Arc<Mutex<Option<String>>>,
    uncaptured: Arc<Mutex<Vec<String>>>,
    pipelines: Mutex<HashMap<bool, Arc<Pipelines>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A device opened, or why none was.
type Opened = Result<Arc<Gpu>, String>;

/// How a device was opened: whether a software adapter was allowed, and the buffer limit a test set.
type OpenedAs = (bool, Option<u64>);

/// The devices opened in this process, by how they were opened: a process opens one device (tests may open others).
static OPENED: Mutex<Vec<(OpenedAs, Opened)>> = Mutex::new(Vec::new());

/// The process's GPU, opened at the first call. Fails with the reason when there is no adapter, when the only one is
/// a software adapter (unless `testing.allow_software`), or when the adapter gives no device; `testing.no_adapter`
/// makes the adapter request return none, and `testing.device_buffer_bytes` opens a device of its own that refuses
/// larger buffers.
pub fn open(testing: &Testing) -> Opened {
    if testing.no_adapter {
        return Err(
            "no GPU adapter: the adapter request returned none (a test's switch)".to_string(),
        );
    }
    let key = (testing.allow_software, testing.device_buffer_bytes);
    let mut opened = lock(&OPENED);
    if let Some((_, result)) = opened.iter().find(|(as_, _)| *as_ == key) {
        return result.clone();
    }
    let result = Gpu::open(testing.allow_software, testing.device_buffer_bytes).map(Arc::new);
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
    fn open(allow_software: bool, buffer_bytes: Option<u64>) -> Result<Self, String> {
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
        let offered = adapter.limits();
        let limits = wgpu::Limits {
            max_buffer_size: offered.max_buffer_size,
            max_storage_buffer_binding_size: offered.max_storage_buffer_binding_size,
            ..wgpu::Limits::downlevel_defaults()
        };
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
        let uncaptured = Arc::new(Mutex::new(Vec::new()));
        {
            let lost = lost.clone();
            device.set_device_lost_callback(move |reason, message| {
                *lock(&lost) = Some(format!("the device was lost ({reason:?}: {message})"));
            });
            let uncaptured = uncaptured.clone();
            device.on_uncaptured_error(Arc::new(move |error: wgpu::Error| {
                let mut errors = lock(&uncaptured);
                if errors.len() < 16 {
                    errors.push(error.to_string());
                }
            }));
        }
        Ok(Self {
            device,
            queue,
            info,
            limits,
            timestamps,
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

    /// Errors the device reported outside an error scope since the last call, if any.
    pub fn take_uncaptured(&self) -> Vec<String> {
        std::mem::take(&mut *lock(&self.uncaptured))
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

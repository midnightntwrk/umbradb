//! A table's part on the GPU: its cells and its blocks' compiled matrices, allocated once for the table's capacity,
//! the blocks of a step copied in one submission, and a call answered in one submission.

use super::device::{scoped, Gpu, Pipelines};
use super::kernels::{MAX_REQUESTS_PER_INVOCATION, PACK_ROWS, SCAN_COLUMNS};
use crate::device::{Mode, KEY_WORDS, MATRIX_BYTES, MATRIX_WORDS, MAX_BATCH};
use crate::{CheckedRequest, MatrixWords, ServedBlock};
use ipir_sp_client::profile::{HEADER_BYTES, KEY_BYTES, RESPONSE_BITS, RING};
use std::sync::Arc;
use std::time::Duration;

/// Byte offset of a request's selection words: after the magic, the setup identifier and the key.
const SELECTION_OFFSET: usize = HEADER_BYTES + KEY_BYTES;
/// Invocations a dispatch should have at least, to keep the device busy; segments are made shorter until it has.
const TARGET_INVOCATIONS: u64 = 65_536;
/// Rows a segment of the first pass, longest first: powers of two, so each divides every table's rows.
const SEGMENT_ROWS: [usize; 4] = [2048, 1024, 512, 256];
/// The largest partial-sum buffer the first pass of a call makes; past it, segments get longer.
const PARTIAL_BUDGET: u64 = 512 << 20;
/// Timestamps a timed call writes: the start and the end of its unpacking, first pass and packing.
const STAMPS: u32 = 6;
/// How long a call waits for the device before it is a failure.
const DEVICE_WAIT: Duration = Duration::from_secs(120);

/// How a table is laid out on the device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Layout {
    pub rows: usize,
    /// Column blocks allocated.
    pub capacity: usize,
    /// Rows a chunk of cells (each chunk one buffer at most the binding limit).
    pub chunk_rows: usize,
    /// Compiled matrices a buffer.
    pub matrices_per_chunk: usize,
    /// Bytes kept on the device from the build to the release: 2 a cell of the capacity, 32 MiB a block.
    pub resident: u64,
    /// Bytes a call of 32 requests at the full capacity makes for its duration.
    pub scratch: u64,
}

impl Layout {
    /// The layout of a table of `rows` rows for `capacity` blocks, with chunks of at most `chunk_limit` bytes, on a
    /// device whose largest binding is `binding`. Fails when the table cannot be laid out within the device's limits.
    pub fn new(
        rows: usize,
        capacity: usize,
        chunk_limit: u64,
        binding: u64,
    ) -> Result<Self, String> {
        let cols = capacity * RING;
        let row_bytes = (cols * 2) as u64;
        let mut chunk_rows = (chunk_limit / row_bytes) as usize;
        chunk_rows -= chunk_rows % if chunk_rows >= 2048 { 2048 } else { 256 };
        if chunk_rows < 256 {
            return Err(format!(
                "256 rows of {cols} cells ({} bytes) exceed the largest buffer a table binds ({chunk_limit} bytes)",
                256 * row_bytes
            ));
        }
        if MATRIX_BYTES > binding {
            return Err(format!(
                "a compiled matrix ({MATRIX_BYTES} bytes) exceeds the device's largest binding ({binding} bytes)"
            ));
        }
        let mut layout = Self {
            rows,
            capacity,
            chunk_rows: chunk_rows.min(rows),
            matrices_per_chunk: ((chunk_limit / MATRIX_BYTES) as usize).max(1),
            resident: rows as u64 * row_bytes + capacity as u64 * MATRIX_BYTES,
            scratch: 0,
        };
        let full = layout.call(capacity, MAX_BATCH, Mode::Answer);
        if full.partial_bytes > binding {
            return Err(format!(
                "a call of 32 requests at {cols} columns needs a partial-sum buffer of {} bytes, more than the device's \
                 largest binding ({binding} bytes)",
                full.partial_bytes
            ));
        }
        layout.scratch = full.scratch_bytes;
        Ok(layout)
    }

    fn cols(&self) -> usize {
        self.capacity * RING
    }

    /// How a call of `count` requests (at most [`MAX_BATCH`]) on the first `served` blocks is laid out.
    pub fn call(&self, served: usize, count: usize, mode: Mode) -> CallShape {
        let g = if count <= 1 {
            1
        } else {
            MAX_REQUESTS_PER_INVOCATION
        };
        let padded = count.div_ceil(g) * g;
        let groups = padded / g;
        let cols = served * RING;
        let (scan, pack) = (mode.scans(), mode.packs());
        let segment_rows = if scan {
            let fits: Vec<usize> = SEGMENT_ROWS
                .iter()
                .copied()
                .filter(|&s| self.chunk_rows.is_multiple_of(s))
                .collect();
            let pairs = (cols / SCAN_COLUMNS) as u64;
            let within = |s: usize| ((self.rows / s) * padded * cols * 8) as u64 <= PARTIAL_BUDGET;
            let candidates: Vec<usize> = fits.iter().copied().filter(|&s| within(s)).collect();
            match candidates
                .iter()
                .find(|&&s| pairs * groups as u64 * (self.rows / s) as u64 >= TARGET_INVOCATIONS)
            {
                Some(&s) => s,
                None => candidates.last().copied().unwrap_or(fits[0]),
            }
        } else {
            0
        };
        let scan_segments = if scan { self.rows / segment_rows } else { 0 };
        let pack_segments = if pack {
            let mut s = 1;
            while s < 16 && ((served * (RING / PACK_ROWS) * groups * s) as u64) < TARGET_INVOCATIONS
            {
                s *= 2;
            }
            s
        } else {
            0
        };
        let partial_bytes = ((scan_segments + pack_segments) * padded * cols * 8) as u64;
        let out_bytes = match mode {
            Mode::Answer => (count * cols * RESPONSE_BITS / 8) as u64,
            _ => (count * cols * 8) as u64,
        };
        let request_bytes = ipir_sp_client::profile::request_bytes(self.rows) as u64;
        let scratch_bytes = count as u64 * request_bytes
            + 8
            + if scan {
                (self.rows * padded * 16) as u64
            } else {
                0
            }
            + if pack {
                (KEY_WORDS * padded * 16) as u64
            } else {
                0
            }
            + partial_bytes
            + 2 * out_bytes;
        CallShape {
            count,
            padded,
            g,
            groups,
            segment_rows,
            scan_segments,
            pack_segments,
            partial_bytes,
            out_bytes,
            scratch_bytes,
        }
    }
}

/// How one call is laid out on the device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CallShape {
    pub count: usize,
    pub padded: usize,
    /// Requests an invocation.
    pub g: usize,
    pub groups: usize,
    pub segment_rows: usize,
    pub scan_segments: usize,
    pub pack_segments: usize,
    pub partial_bytes: u64,
    pub out_bytes: u64,
    /// Every buffer the call makes: the requests, the limbs, the partial sums, the output and its read-back copy.
    pub scratch_bytes: u64,
}

struct CellChunk {
    buffer: wgpu::Buffer,
    row0: usize,
    rows: usize,
}

struct MatrixChunk {
    buffer: wgpu::Buffer,
    block0: usize,
    blocks: usize,
}

/// A table's part on the GPU: its cells in chunks of whole rows and its blocks' compiled matrices in chunks of whole
/// blocks, allocated for its capacity.
pub struct WgpuTable {
    /// The table's number in the process: the device's errors raised while working for it are its.
    pub number: u64,
    pub layout: Layout,
    cells: Vec<CellChunk>,
    matrices: Vec<MatrixChunk>,
}

impl WgpuTable {
    /// Allocates the buffers of table `number` for its whole capacity (the device zero-fills them).
    pub fn allocate(gpu: &Gpu, number: u64, layout: Layout) -> Result<Self, String> {
        let row_bytes = (layout.cols() * 2) as u64;
        let (cells, matrices) = scoped(gpu, || {
            let mut cells = Vec::new();
            let mut row0 = 0;
            while row0 < layout.rows {
                let rows = layout.chunk_rows.min(layout.rows - row0);
                cells.push(CellChunk {
                    buffer: gpu.buffer(
                        "IPIR+SP cells",
                        rows as u64 * row_bytes,
                        wgpu::BufferUsages::STORAGE,
                    ),
                    row0,
                    rows,
                });
                row0 += rows;
            }
            let mut matrices = Vec::new();
            let mut block0 = 0;
            while block0 < layout.capacity {
                let blocks = layout.matrices_per_chunk.min(layout.capacity - block0);
                matrices.push(MatrixChunk {
                    buffer: gpu.buffer(
                        "IPIR+SP matrices",
                        blocks as u64 * MATRIX_BYTES,
                        wgpu::BufferUsages::STORAGE,
                    ),
                    block0,
                    blocks,
                });
                block0 += blocks;
            }
            (cells, matrices)
        })?;
        Ok(Self {
            number,
            layout,
            cells,
            matrices,
        })
    }

    /// Buffers of cells and of matrices.
    pub fn chunks(&self) -> (usize, usize) {
        (self.cells.len(), self.matrices.len())
    }

    /// Copies the cells and compiled matrices of `blocks` (a step's, or the steps' set since the last copy, each with its
    /// matrix as [`crate::device::words`] gives it) to the device, each block into its place in the chunks, in one
    /// submission, and returns that submission. Each block's cells and matrix are staged in buffers of their own for the
    /// submission's length (`rows × 4 KiB` and 32 MiB a block), so that one submission carries them all. The caller
    /// holds the physical lock for writing and records the blocks there once this returns; on a failure it records
    /// none.
    pub fn upload(
        &self,
        gpu: &Gpu,
        pipelines: &Pipelines,
        staged: &[(Arc<ServedBlock>, MatrixWords)],
    ) -> Result<wgpu::SubmissionIndex, String> {
        let rows = self.layout.rows;
        // A block's cells are staged whole, in slabs of whole columns only past the largest binding.
        let column_bytes = rows * 2;
        let slab_cols = ((gpu.binding_limit() as usize / column_bytes / 2) * 2).clamp(2, RING);
        scoped(gpu, || {
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            let mut sources = Vec::with_capacity(staged.len() * (RING.div_ceil(slab_cols) + 1));
            for (block, words) in staged {
                let index = block.index();
                let cells = block.cells();
                for c0 in (0..RING).step_by(slab_cols) {
                    let n = slab_cols.min(RING - c0);
                    let slab = gpu.filled(
                        "IPIR+SP block cells",
                        bytemuck::cast_slice(&cells[c0 * rows..(c0 + n) * rows]),
                        wgpu::BufferUsages::STORAGE,
                    );
                    self.put_cells(gpu, pipelines, &mut encoder, &slab, index, c0, n);
                    sources.push(slab);
                }
                let source = gpu.filled(
                    "IPIR+SP block matrix",
                    bytemuck::cast_slice(&words.words),
                    wgpu::BufferUsages::STORAGE,
                );
                self.put_matrix(gpu, pipelines, &mut encoder, &source, index);
                sources.push(source);
            }
            let index = gpu.queue.submit([encoder.finish()]);
            // The staged buffers are freed once the submission no longer uses them.
            drop(sources);
            index
        })
    }

    /// Puts blocks compiled on the device in their places, each from its pair there (`cells`: its cells column-major,
    /// two a word; `matrix`: its compiled matrix row-major), with the kernels of [`WgpuTable::upload`], in one
    /// submission, and returns it. Nothing is copied from the host. The caller holds the physical lock for writing.
    pub fn install(
        &self,
        gpu: &Gpu,
        pipelines: &Pipelines,
        blocks: &[(usize, &wgpu::Buffer, &wgpu::Buffer)],
    ) -> Result<wgpu::SubmissionIndex, String> {
        scoped(gpu, || {
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            for &(index, cells, matrix) in blocks {
                self.put_cells(gpu, pipelines, &mut encoder, cells, index, 0, RING);
                self.put_matrix(gpu, pipelines, &mut encoder, matrix, index);
            }
            gpu.queue.submit([encoder.finish()])
        })
    }

    /// Encodes the copy of columns `c0..c0 + n` of block `index` from `slab` (those columns' cells, column-major, two
    /// a word) into every chunk of cells.
    #[allow(clippy::too_many_arguments)]
    fn put_cells(
        &self,
        gpu: &Gpu,
        pipelines: &Pipelines,
        encoder: &mut wgpu::CommandEncoder,
        slab: &wgpu::Buffer,
        index: usize,
        c0: usize,
        n: usize,
    ) {
        for chunk in &self.cells {
            let params = gpu.params(&[
                self.layout.rows as u64,
                (index * RING + c0) as u64,
                n as u64,
                chunk.row0 as u64,
                chunk.rows as u64,
                (self.layout.cols() / 2) as u64,
            ]);
            gpu.dispatch(
                encoder,
                &pipelines.upload_cells,
                &[slab, &chunk.buffer, &params],
                (n / 2 * chunk.rows) as u64,
                None,
            );
        }
    }

    /// Encodes the copy of block `index`'s compiled matrix from `source` (row-major `i32` words) into its chunk.
    fn put_matrix(
        &self,
        gpu: &Gpu,
        pipelines: &Pipelines,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Buffer,
        index: usize,
    ) {
        let chunk = &self.matrices[index / self.layout.matrices_per_chunk];
        let words_at = (index - chunk.block0) * MATRIX_WORDS;
        let params = gpu.params(&[RING as u64, KEY_WORDS as u64, words_at as u64]);
        gpu.dispatch(
            encoder,
            &pipelines.upload_matrix,
            &[source, &chunk.buffer, &params],
            MATRIX_WORDS as u64,
            None,
        );
    }

    /// Waits until the device has run `submission`.
    pub fn wait_for(&self, gpu: &Gpu, submission: wgpu::SubmissionIndex) -> Result<(), String> {
        gpu.device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(submission),
                timeout: Some(DEVICE_WAIT),
            })
            .map(drop)
            .map_err(|e| format!("waiting for the device: {e}"))
    }

    /// Runs one batch of a call (at most [`MAX_BATCH`] requests) on the first `served` blocks and reads its result
    /// back: the answers' bodies end to end ([`Mode::Answer`]) or one 64-bit little-endian value a request and
    /// column, request-major. With `timestamps`, also the device's time for the batch, in milliseconds. The caller
    /// holds the physical lock for reading, with those blocks on the device.
    pub fn run(
        &self,
        gpu: &Gpu,
        pipelines: &Pipelines,
        served: usize,
        requests: &[CheckedRequest],
        mode: Mode,
        timestamps: bool,
    ) -> Result<(Vec<u8>, Option<f64>), String> {
        let rows = self.layout.rows;
        let shape = self.layout.call(served, requests.len(), mode);
        let CallShape {
            count,
            padded,
            g,
            groups,
            segment_rows,
            scan_segments,
            pack_segments,
            ..
        } = shape;
        let each = requests[0].bytes().len();
        let cols = served * RING;
        let timestamps = timestamps && gpu.timestamps;
        let usage = wgpu::BufferUsages::STORAGE;
        let (staging, stamps) = scoped(gpu, || {
            // The requests as words, then two words of zeros for the unpacking's 64-bit reads.
            let raw = gpu.buffer(
                "IPIR+SP requests",
                (count * each + 8) as u64,
                usage | wgpu::BufferUsages::COPY_DST,
            );
            for (i, request) in requests.iter().enumerate() {
                gpu.queue
                    .write_buffer(&raw, (i * each) as u64, request.bytes());
            }
            let partial = gpu.buffer("IPIR+SP partial sums", shape.partial_bytes, usage);
            let out = gpu.buffer(
                "IPIR+SP output",
                shape.out_bytes,
                usage | wgpu::BufferUsages::COPY_SRC,
            );
            let staging = gpu.buffer(
                "IPIR+SP read-back",
                shape.out_bytes,
                wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            );
            // Each stage's first pass writes its start and its last pass its end: the unpacking (0, 1), the first pass
            // (2, 3), the packing (4, 5). The finish (the partial sums added, rounded and packed) is not timed: on this
            // Mac's Metal through `wgpu` the samples of a submission's last compute pass were seldom written (2 calls of
            // 16, where the finish took 0.07 and 0.98 ms of 17.8 and 66.2), whatever pass that was.
            let query_set = timestamps.then(|| {
                gpu.device.create_query_set(&wgpu::QuerySetDescriptor {
                    label: Some("IPIR+SP call time"),
                    ty: wgpu::QueryType::Timestamp,
                    count: STAMPS,
                })
            });
            let stamp = |begin: Option<u32>, end: Option<u32>| {
                query_set
                    .as_ref()
                    .filter(|_| begin.is_some() || end.is_some())
                    .map(|query_set| wgpu::ComputePassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: begin,
                        end_of_pass_write_index: end,
                    })
            };
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            let unpack = |key: bool| {
                gpu.params(&[
                    count as u64,
                    padded as u64,
                    (each / 4) as u64,
                    if key { KEY_WORDS } else { rows } as u64,
                    (SELECTION_OFFSET * 8) as u64,
                    (HEADER_BYTES * 8) as u64,
                ])
            };
            let query = mode.scans().then(|| {
                let limbs = gpu.buffer("IPIR+SP query limbs", (rows * padded * 16) as u64, usage);
                gpu.dispatch(
                    &mut encoder,
                    &pipelines.unpack_query,
                    &[&raw, &limbs, &unpack(false)],
                    (count * rows) as u64,
                    stamp(Some(0), (!mode.packs()).then_some(1)),
                );
                limbs
            });
            let key = mode.packs().then(|| {
                let limbs =
                    gpu.buffer("IPIR+SP key limbs", (KEY_WORDS * padded * 16) as u64, usage);
                gpu.dispatch(
                    &mut encoder,
                    &pipelines.unpack_key,
                    &[&raw, &limbs, &unpack(true)],
                    (count * KEY_WORDS) as u64,
                    stamp((!mode.scans()).then_some(0), Some(1)),
                );
                limbs
            });
            if let Some(query) = &query {
                let last = self.cells.len() - 1;
                for (i, chunk) in self.cells.iter().enumerate() {
                    let params = gpu.params(&[
                        (cols / SCAN_COLUMNS) as u64,
                        segment_rows as u64,
                        (chunk.rows / segment_rows) as u64,
                        chunk.row0 as u64,
                        (chunk.row0 / segment_rows) as u64,
                        padded as u64,
                        groups as u64,
                        cols as u64,
                        RING as u64,
                        0,
                        (self.layout.cols() / SCAN_COLUMNS) as u64,
                    ]);
                    gpu.dispatch(
                        &mut encoder,
                        &pipelines.scan[g - 1],
                        &[&chunk.buffer, query, &partial, &params],
                        ((cols / SCAN_COLUMNS) * groups * (chunk.rows / segment_rows)) as u64,
                        stamp((i == 0).then_some(2), (i == last).then_some(3)),
                    );
                }
            }
            if let Some(key) = &key {
                let packed: Vec<&MatrixChunk> =
                    self.matrices.iter().filter(|c| c.block0 < served).collect();
                let last = packed.len() - 1;
                for (i, chunk) in packed.into_iter().enumerate() {
                    let blocks = chunk.blocks.min(served - chunk.block0);
                    let params = gpu.params(&[
                        blocks as u64,
                        chunk.block0 as u64,
                        pack_segments as u64,
                        (KEY_WORDS / pack_segments) as u64,
                        padded as u64,
                        groups as u64,
                        cols as u64,
                        scan_segments as u64,
                        RING as u64,
                        KEY_WORDS as u64,
                    ]);
                    gpu.dispatch(
                        &mut encoder,
                        &pipelines.pack[g - 1],
                        &[&chunk.buffer, key, &partial, &params],
                        (blocks * (RING / PACK_ROWS) * groups * pack_segments) as u64,
                        stamp((i == 0).then_some(4), (i == last).then_some(5)),
                    );
                }
            }
            let params = gpu.params(&[
                count as u64,
                padded as u64,
                cols as u64,
                (scan_segments + pack_segments) as u64,
            ]);
            let (finish, invocations) = match mode {
                Mode::Answer => (&pipelines.finish_answer, count * (cols / 16)),
                _ => (&pipelines.finish_words, count * cols),
            };
            gpu.dispatch(
                &mut encoder,
                finish,
                &[&partial, &out, &params],
                invocations as u64,
                None,
            );
            encoder.copy_buffer_to_buffer(&out, 0, &staging, 0, shape.out_bytes);
            let index = gpu.queue.submit([encoder.finish()]);
            let stamps = query_set.as_ref().map(|query_set| {
                let mut encoder = gpu.device.create_command_encoder(&Default::default());
                let resolved = gpu.buffer(
                    "IPIR+SP call time",
                    u64::from(STAMPS) * 8,
                    wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
                );
                let read = gpu.buffer(
                    "IPIR+SP call time read-back",
                    u64::from(STAMPS) * 8,
                    wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                );
                encoder.resolve_query_set(query_set, 0..STAMPS, &resolved, 0);
                encoder.copy_buffer_to_buffer(&resolved, 0, &read, 0, u64::from(STAMPS) * 8);
                (read, gpu.queue.submit([encoder.finish()]))
            });
            ((staging, index), stamps)
        })?;
        let (staging, index) = staging;
        let bytes = read_back(gpu, &staging, &index)?;
        let device_ms = match stamps {
            Some((read, index)) => {
                let ticks: Vec<u64> = read_back(gpu, &read, &index)?
                    .chunks_exact(8)
                    .map(|b| u64::from_le_bytes(b.try_into().expect("8 bytes")))
                    .collect();
                let period = f64::from(gpu.queue.get_timestamp_period());
                let span = |a: usize, b: usize| {
                    (ticks[a] != 0 && ticks[b] > ticks[a] && ticks[b] != u64::MAX)
                        .then(|| (ticks[b] - ticks[a]) as f64 * period / 1e6)
                };
                let stages = [
                    span(0, 1),
                    if mode.scans() { span(2, 3) } else { Some(0.0) },
                    if mode.packs() { span(4, 5) } else { Some(0.0) },
                ];
                stages.iter().copied().sum::<Option<f64>>()
            }
            None => None,
        };
        Ok((bytes, device_ms))
    }
}

/// Waits for submission `index` and copies the mappable buffer `buffer` to the host.
fn read_back(
    gpu: &Gpu,
    buffer: &wgpu::Buffer,
    index: &wgpu::SubmissionIndex,
) -> Result<Vec<u8>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    scoped(gpu, || {
        buffer.map_async(wgpu::MapMode::Read, .., move |result| {
            let _ = tx.send(result);
        })
    })?;
    gpu.device
        .poll(wgpu::PollType::Wait {
            submission_index: Some(index.clone()),
            timeout: Some(DEVICE_WAIT),
        })
        .map_err(|e| format!("waiting for the device: {e}"))?;
    let mapped = match rx.try_recv() {
        Ok(result) => result,
        Err(_) => {
            gpu.device
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(DEVICE_WAIT),
                })
                .map_err(|e| format!("waiting for the device: {e}"))?;
            rx.recv_timeout(DEVICE_WAIT)
                .map_err(|_| "the device did not hand back a call's result".to_string())?
        }
    };
    mapped.map_err(|e| format!("reading a call's result back: {e}"))?;
    gpu.check_lost()?;
    let bytes = buffer
        .get_mapped_range(..)
        .map_err(|e| format!("reading a call's result back: {e}"))?
        .to_vec();
    buffer.unmap();
    Ok(bytes)
}

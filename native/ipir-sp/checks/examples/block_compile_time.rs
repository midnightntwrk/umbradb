//! Times one column block's compile alone (`NativeServer::compile_block`: the block's hints, then its packing state)
//! at the production profile, setup without the column count, zero seed and snapshot, random cells.
//!
//! ```sh
//! block_compile_time [<rows,rows,...>] [<cell stream>]   # default 2048,8192,16384,32768 and 1
//! ```
//!
//! Prints one JSON line per row count: the wall time of the call and the block's own timing (`hints`, `packing` = mask
//! trace and matrix compilation, `compile` = the whole call), with the build (`fastBlockCompile`) and Rayon's thread
//! count. A first compile at 2,048 rows warms the thread pool and is not printed. Setups and cells are made before the
//! clock starts. `../time-block-compile.sh` runs it alternately in both builds.
use ipir_sp::native::NativeServer;
use ipir_sp_checks::{pack_digest::digest_cells, setup, RING};
use std::time::{Duration, Instant};

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let all_rows: Vec<usize> = args
        .first()
        .map_or("2048,8192,16384,32768", String::as_str)
        .split(',')
        .map(|x| x.trim().parse().expect("a row count"))
        .collect();
    let stream: u64 = args.get(1).map_or(1, |x| x.parse().expect("a cell stream"));
    let fast = cfg!(feature = "fast-block-compile");

    let warm = setup(2048, RING);
    NativeServer::compile_block(&warm, digest_cells(2048, stream)).unwrap();

    for rows in all_rows {
        let setup = setup(rows, RING);
        let cells = digest_cells(rows, stream);
        let start = Instant::now();
        let block = NativeServer::compile_block(&setup, cells).unwrap();
        let wall = start.elapsed();
        let o = block.offline_timing();
        println!(
            "{{\"rows\":{rows},\"cols\":{RING},\"fastBlockCompile\":{fast},\"rayonThreads\":{},\"wallMs\":{:.2},\
             \"hintsMs\":{:.2},\"packingMs\":{:.2},\"compileMs\":{:.2}}}",
            rayon::current_num_threads(),
            ms(wall),
            ms(o.hints),
            ms(o.packing),
            ms(o.total)
        );
    }
}

//! Prints upstream's noise report for one table of the production profile whose setup is made without the column
//! count (zero seeds), as the tests compute it. Feed it to upstream's certificate script:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --example noise_report -- 32768 2048 --all-max > r.json
//! python3 -I vendor/ipir-sp/reinspiring/tools/security/certify_native.py r.json --screens
//! ```
//!
//! Arguments: `<rows> <cols>`, both multiples of 2,048, and `--all-max` for every cell 0xFFFF instead of upstream's
//! random stream.
use ipir_sp_checks::{noise_report, Cells};

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let all_max = args.iter().any(|a| a == "--all-max");
    args.retain(|a| a != "--all-max");
    let [rows, cols] = args.as_slice() else {
        eprintln!("usage: noise_report <rows> <cols> [--all-max]");
        std::process::exit(2);
    };
    let (rows, cols): (usize, usize) = (rows.parse().expect("rows"), cols.parse().expect("cols"));
    let cells = if all_max {
        Cells::AllMax
    } else {
        Cells::Random
    };
    eprintln!("noise report for {rows} × {cols}, cells {cells:?}");
    println!("{}", noise_report(rows, cols, cells));
}

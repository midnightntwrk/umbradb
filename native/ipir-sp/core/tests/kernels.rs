//! Every WGSL kernel of the GPU backend parses and validates as `wgpu`'s shader compiler takes it, without a device;
//! the kernels of a column block's compile are, for every table shape checked, the text the NVIDIA benchmark's own code
//! makes (`tests/data/benchmark-build-kernels.json`).

#![cfg(feature = "wgpu")]

use ipir_sp_core::device::BuildPrep;
use ipir_sp_core::gpu::{build_kernels, kernels};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn validate_with(label: &str, entry: &str, wgsl: &str, workgroup: [u32; 3]) {
    let module = naga::front::wgsl::parse_str(wgsl)
        .unwrap_or_else(|e| panic!("{label} does not parse:\n{}", e.emit_to_string(wgsl)));
    naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::empty(),
    )
    .validate(&module)
    .unwrap_or_else(|e| panic!("{label} does not validate: {e:?}"));
    assert!(
        module.entry_points.iter().any(|e| e.name == entry
            && e.stage == naga::ShaderStage::Compute
            && e.workgroup_size == workgroup),
        "{label} has a compute entry point {entry} of {workgroup:?} invocations",
    );
}

fn validate(label: &str, entry: &str, wgsl: &str) {
    validate_with(label, entry, wgsl, [kernels::WORKGROUP, 1, 1]);
}

/// The table shapes whose build kernels the benchmark's text was recorded for.
const SHAPES: [usize; 4] = [2048, 4096, 14_336, 32_768];

fn recorded() -> Value {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/benchmark-build-kernels.json");
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn the_build_kernels_are_the_benchmarks_text_at_every_shape_recorded() {
    let recorded = recorded();
    let shapes = recorded["shapes"].as_array().unwrap();
    assert_eq!(
        shapes
            .iter()
            .map(|s| s["rows"].as_u64().unwrap() as usize)
            .collect::<Vec<_>>(),
        SHAPES
    );
    for shape in shapes {
        let rows = shape["rows"].as_u64().unwrap() as usize;
        let prep = BuildPrep::for_rows(rows).unwrap();
        // The tables the benchmark's code made its kernels from are these.
        assert_eq!(
            hex(&Sha256::digest(prep.to_bytes())),
            shape["tablesSha256"].as_str().unwrap(),
            "{rows} rows: the tables file"
        );
        let ours = build_kernels::all(&prep);
        let theirs = shape["kernels"].as_array().unwrap();
        assert_eq!(ours.len(), theirs.len(), "{rows} rows: the kernels");
        for kernel in &ours {
            let entry = kernel.kernel.entry();
            let want = theirs
                .iter()
                .find(|k| k["entry"] == entry)
                .unwrap_or_else(|| panic!("{rows} rows: the benchmark has no kernel {entry}"));
            assert_eq!(
                (
                    kernel.wgsl.len(),
                    hex(&Sha256::digest(kernel.wgsl.as_bytes()))
                ),
                (
                    want["bytes"].as_u64().unwrap() as usize,
                    want["sha256"].as_str().unwrap().to_string()
                ),
                "{rows} rows: the text of {entry}"
            );
        }
    }
}

#[test]
fn every_build_kernel_parses_and_validates_at_every_shape_recorded() {
    for rows in SHAPES {
        let prep = BuildPrep::for_rows(rows).unwrap();
        for kernel in build_kernels::all(&prep) {
            validate_with(
                &format!("{} ({rows} rows)", kernel.label),
                kernel.kernel.entry(),
                &kernel.wgsl,
                kernel.kernel.workgroup(),
            );
        }
    }
}

#[test]
fn only_the_hints_read_the_rows() {
    // A table's shape enters every kernel's text only as the constants ROWS and POLYS, and only the hints read them:
    // the other kernels of one shape compile a block of any other (the backend compiles them once).
    let (a, b) = (
        BuildPrep::for_rows(2048).unwrap(),
        BuildPrep::for_rows(14_336).unwrap(),
    );
    for kernel in build_kernels::Kernel::ALL {
        let strip = |prep: &BuildPrep| {
            kernel
                .wgsl(prep)
                .lines()
                .filter(|l| !l.starts_with("const ROWS = ") && !l.starts_with("const POLYS = "))
                .collect::<Vec<_>>()
                .join("\n")
        };
        assert!(strip(&a) == strip(&b), "{}", kernel.entry());
        let text = kernel.wgsl(&a);
        let uses = text
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .filter(|token| *token == "ROWS" || *token == "POLYS")
            .count();
        // Each is named once where it is declared.
        assert_eq!(uses > 2, kernel.per_shape(), "{}", kernel.entry());
    }
    // `K` holds each section at its offset.
    let layout = build_kernels::kc_layout(&a);
    let words = build_kernels::kc_words(&a);
    assert_eq!(words.len(), layout.words);
    assert_eq!(layout.words % 64, 0);
    for (&offset, name) in layout.offsets.iter().zip(build_kernels::KC_SECTIONS) {
        let section = a.section(name).unwrap();
        assert_eq!(&words[offset..offset + section.len()], section, "{name}");
    }
}

#[test]
fn every_kernel_of_the_variant_parses_and_validates() {
    for fault in [false, true] {
        let all = kernels::all(fault);
        assert_eq!(all.len(), 10);
        for kernel in &all {
            validate(&kernel.label, kernel.entry, &kernel.wgsl);
        }
    }
}

#[test]
fn the_probes_fault_changes_one_constant_of_one_kernel() {
    let (good, bad) = (kernels::all(false), kernels::all(true));
    let differ: Vec<&str> = good
        .iter()
        .zip(&bad)
        .filter(|(a, b)| a.wgsl != b.wgsl)
        .map(|(a, _)| a.entry)
        .collect();
    assert_eq!(differ, ["finish_answer"]);
    let (a, b) = (&good[8].wgsl, &bad[8].wgsl);
    let changed: Vec<(&str, &str)> = a.lines().zip(b.lines()).filter(|(x, y)| x != y).collect();
    assert_eq!(changed.len(), 1, "{changed:?}");
    assert!(changed[0].0.contains(">> 31u") && changed[0].1.contains(">> 30u"));
}

#[test]
fn the_first_pass_takes_the_row_stride_apart_from_the_width_scanned() {
    for g in 1..=2 {
        let scan = kernels::scan(g);
        assert!(scan.contains("let w = table[local * p.a10 + pair];"));
        assert!(scan.contains("let pair = rest % p.a0;"));
    }
}

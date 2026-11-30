//! Every WGSL kernel of the GPU backend parses and validates as `wgpu`'s shader compiler takes it, without a device.

#![cfg(feature = "wgpu")]

use ipir_sp_core::gpu::kernels;

fn validate(label: &str, entry: &str, wgsl: &str) {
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
            && e.workgroup_size == [kernels::WORKGROUP, 1, 1]),
        "{label} has a compute entry point {entry} of {} invocations",
        kernels::WORKGROUP
    );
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

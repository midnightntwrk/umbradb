//! A GPU whose adapter does not offer a column block's compile its workgroups (1,024 invocations, 32 KB of workgroup
//! memory) answers through `wgpu` and compiles no block: the CPU compiles them, as before, and its steps are copied
//! from the host. The adapter's limits are lowered to WebGPU's defaults by a test switch that holds for the whole
//! process, so this file is a process of its own.
#![cfg(feature = "wgpu")]

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::Device;
use ipir_sp_core::probe::WGPU;
use ipir_sp_core::Table;

#[test]
fn a_device_without_the_build_workgroups_answers_and_its_blocks_are_compiled_on_the_cpu() {
    // Before the process opens any device.
    ipir_sp_core::gpu::take_compute_limits_as_defaults();
    let Some(gpu) = gpu_or_skip() else { return };
    let why = gpu.builds_refused().expect("the device compiles no block");
    assert!(
        why.starts_with(
            "the adapter offers a column block's compile 256 invocations a workgroup where it needs 1024, 256 \
             invocations of a workgroup on x where it needs 1024, "
        ) && why.ends_with(" bytes of workgroup memory where it needs 32768"),
        "{why}"
    );
    assert!(!gpu.device().compiles());
    // The probe did not try a compile on the device, so it refused nothing.
    assert_eq!(gpu.compiles_refused(), None);
    let rows = 2048;
    let first = cells(rows, 2 * RING, 961);
    let placement = probed().placement(Some(WGPU)).unwrap();
    let table = Table::build_placed(rows, 3, blocks(rows, &first), &placement)
        .unwrap()
        .0;
    let (call, _) = call_of(rows, 4, 960);
    assert_eq!(table.respond(&call).unwrap().backend, WGPU);
    let (uploads, compiles) = (gpu.upload_counts(), gpu.compile_counts());
    table.write(3, RING + 5, &[7, 8, 9]).unwrap();
    let done = table.compile_block(1).unwrap();
    // The CPU compiled it, silently: the device never compiles here.
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    assert_eq!(gpu.compile_counts(), compiles);
    let answered = table.respond(&call).unwrap();
    assert_eq!(answered.backend, WGPU);
    assert!(answered.bytes == cpu_answers(&table, &call));
    let after = gpu.upload_counts();
    assert_eq!(
        (after.copies, after.blocks),
        (uploads.copies + 1, uploads.blocks + 1),
        "the step was copied from the host"
    );
}
